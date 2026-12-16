// Daily leak report: one message a team reads every morning. Pure: takes the audit result (and an optional previous
// state for trends and "saved this month") and returns the message for Slack, Feishu, DingTalk, Discord, Teams or JSON.
const fmtUsd = (v) => { const x = Number(v || 0); return x >= 100 ? `$${x.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : `$${x.toFixed(2)}`; };
const pct = (a, b) => (Number(b) > 0 ? Math.round((Number(a) / Number(b)) * 1000) / 10 : 0);

export const FIX = {
  CACHE_PREFIX_NOT_READ: 'Keep the cached prefix byte-identical: move timestamps, ids and per-user text after the last cache breakpoint; sort tool definitions.',
  CACHE_WRITE_NEVER_READ: 'Stop writing a cache that is never read: drop cache_control on one-off requests or lengthen the reuse window.',
  CACHE_WRITE_1H_SHORT_GAPS: 'Use the 5-minute cache TTL: requests reuse the prefix within minutes, 1-hour writes cost more.',
  DEARER_THAN_VENDOR_SAME_WEIGHTS: 'Call the vendor channel directly (same weights, lower list price).',
  CONTEXT_TIER_CLIFF: 'Trim the prompt below the long-context tier boundary; the higher rate applies to the whole request.',
  MODEL_NOT_IN_ENDPOINT_POLICY: 'Route this endpoint back to its allowed model.',
  REQUEST_BURST_LOOP: 'An agent is looping: add a step limit or dedupe identical calls.',
  DUPLICATE_REQUEST: 'Deduplicate retries (idempotency key) before they reach the API.',
  INVOICE_ABOVE_RATE_CARD: 'Billed above the published rate after all modifiers: open a billing dispute with the Etuki evidence pack.',
};

/**
 * res: auditTeam() result. opts: { title, period: 'yesterday', billedUsd (provider cost report), state: { month, saved_usd, last_waste_usd, history[] }, dashboardUrl }
 * Returns { text, blocks, state } — state is persisted by the caller (local file) for trends.
 */
export function dailyReport(res, opts = {}) {
  const s = res.summary || {};
  const spend = opts.billedUsd ?? s.billed_usd ?? s.ledger_usd ?? '0';
  const waste = Number(s.recoverable_usd || 0);
  const month = new Date().toISOString().slice(0, 7);
  const st = { month, saved_usd: 0, last_waste_usd: null, history: [], ...(opts.state || {}) };
  if (st.month !== month) Object.assign(st, { month, saved_usd: 0 });
  // A leak that shrank since the last report counts as money saved this month.
  if (st.last_waste_usd !== null && waste < st.last_waste_usd) st.saved_usd = Number((st.saved_usd + (st.last_waste_usd - waste)).toFixed(6));
  const trend = st.last_waste_usd === null ? '' : waste > st.last_waste_usd ? ` (▲ ${fmtUsd(waste - st.last_waste_usd)} vs last report)` : waste < st.last_waste_usd ? ` (▼ ${fmtUsd(st.last_waste_usd - waste)})` : ' (unchanged)';
  st.last_waste_usd = waste; st.history = [...(st.history || []), { at: new Date().toISOString(), spend_usd: Number(spend), waste_usd: waste }].slice(-60);
  const top = (res.pinpoints || []).slice(0, 3).map((p, i) => {
    const where = (p.located_at || []).map((x) => x.name).filter(Boolean).join(' › ') || 'all scopes';
    const trig = p.trigger?.commit_after ? ` · since commit ${String(p.trigger.commit_after).slice(0, 8)}` : p.trigger?.prefix_fingerprint_after ? ' · prefix changed' : '';
    return `${i + 1}. ${fmtUsd(p.waste_usd)} ${p.label} at ${where}${trig}\n   Fix: ${FIX[p.cause] || p.cause || 'see the audit'}`;
  });
  const alerts = (res.alerts || []).slice(0, 5).map((a) => `• ${a.type} ${[a.scope?.team, a.scope?.key].filter(Boolean).join(' › ')}`);
  const title = opts.title || 'Etuki daily AI spend report';
  const lines = [
    `*${title}* — ${opts.period || 'last 24 h'}`,
    `Spend ${fmtUsd(spend)} · recoverable ${fmtUsd(waste)} (${pct(waste, spend)}%)${trend}`,
    `Saved this month: ${fmtUsd(st.saved_usd)} · ${s.priced ?? 0}/${s.requests ?? 0} usage rows priced on vendor rate cards`,
    ...(top.length ? ['', 'Top leaks:', ...top] : ['', 'No leak found.']),
    ...(alerts.length ? ['', 'Alerts:', ...alerts] : []),
    ...(s.unpriced ? [`(${s.unpriced} rows not priced: model not in the ledger yet)`] : []),
    ...(opts.dashboardUrl ? ['', opts.dashboardUrl] : []),
  ];
  return { text: lines.join('\n'), state: st, summary: { spend_usd: String(spend), recoverable_usd: String(waste), saved_this_month_usd: String(st.saved_usd), top: (res.pinpoints || []).slice(0, 3) } };
}

export function formatFor(format, report) {
  const text = report.text;
  if (format === 'slack') return { text };
  if (format === 'discord') return { content: text.slice(0, 1990) };
  if (format === 'feishu') return { msg_type: 'text', content: { text: text.replace(/\*/g, '') } };
  if (format === 'dingtalk') return { msgtype: 'markdown', markdown: { title: 'Etuki daily report', text } };
  if (format === 'teams') return { type: 'message', text };
  return report;
}
