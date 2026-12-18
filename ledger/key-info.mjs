// Key information for every tool result: one headline line plus a few labelled figures, so any client
// (MCP chat UIs, the REST console, the website) can show what matters first, while the call is still running too.
const money = (v) => (v === null || v === undefined || v === '' ? '\u2014' : `$${v}`);
const pct = (v) => (v === null || v === undefined ? '\u2014' : `${v}%`);
const m = (label, value, tone = 'neutral') => ({ label, value: value === undefined || value === null ? '\u2014' : String(value), tone });

const SPECIFIC = {
  channel_trust_check: (o) => ({
    headline: o.recommended ? `Use ${o.recommended.channel} (grade ${o.recommended.grade}) for ${o.model}` : (o.status === 'OK' ? `No channel for ${o.model} meets the grade` : o.status),
    metrics: [m('Channels', o.channels?.length), m('Probed', o.probe_data?.channels_probed_for_model ?? 0),
      ...(o.channels || []).slice(0, 4).map((c) => m(c.channel, `${c.grade ?? 'not probed'} · $${c.usd_per_1m?.input ?? '\u2014'} in${c.warnings?.length ? ` · ${c.warnings[0]}` : ''}`, c.grade === 'F' ? 'bad' : c.grade === 'A' ? 'good' : 'neutral')),
      ...(o.stale_consensus_flag ? [m('Vendor price', 'aggregator consensus, vendor page not confirmed recently', 'warn')] : [])],
    next: o.recommended ? null : 'Lower min_grade, or check https://www.etuki.com/probes for which channels are probed.' }),
  attribute_team_spend_waste: (o) => ({
    headline: o.headline || (o.status === 'OK' ? 'No leak found' : o.status),
    metrics: [m('Requests priced', o.summary ? `${o.summary.priced}/${o.summary.requests}` : null), m('Billed', money(o.summary?.billed_usd)), m('Ledger', money(o.summary?.ledger_usd)),
      m('Recoverable', `${money(o.summary?.recoverable_usd)} (${pct(o.summary?.recoverable_pct)})`, Number(o.summary?.recoverable_pct) >= 5 ? 'bad' : Number(o.summary?.recoverable_pct) > 0 ? 'warn' : 'good'),
      ...((o.alerts || []).length ? [m('Alerts', `${o.alerts.filter((x) => x.severity === 'CRITICAL').length} critical, ${o.alerts.length} total`, o.alerts.some((x) => x.severity === 'CRITICAL') ? 'bad' : 'warn')] : []),
      ...(o.pinpoints || []).slice(0, 3).map((p) => m(p.label, `${money(p.waste_usd)} \u2192 ${p.located_at.map((s) => s.name).join(' \u203a ') || 'all'}`, 'bad'))],
    next: o.pinpoints?.[0]?.fix ?? null }),
  reconcile_usage_receipt: (o) => ({
    headline: `${o.verdict || o.status}: billed ${money(o.billed_usd ?? o.actual_billed_usd)} vs ledger ${money(o.expected_usd)}`,
    metrics: [m('Verdict', o.verdict || o.status, o.verdict === 'MATCH' ? 'good' : /ABOVE/.test(o.verdict || '') ? 'bad' : 'warn'), m('Variance', o.verdict === 'UNVERIFIED_RATE' ? 'withheld: single-source rate' : money(o.variance_usd)), m('Channel', o.channel), m('Evidence age', o.evidence_newest_at)],
    next: o.explanation?.explained?.[0]?.hypotheses?.join(' + ') || null }),
  auto_route_task_by_quality_tier: (o) => ({
    headline: o.decision ? `Use ${o.decision.model} @ ${o.decision.channel} (${o.decision.variant}): save ${money(o.decision.saving_usd)} (${pct(o.decision.saving_pct)})` : o.status,
    metrics: [m('Baseline', `${o.baseline?.model ?? '\u2014'} ${money(o.baseline?.total_usd)}`), m('Routed', money(o.decision?.total_usd), 'good'), m('Quality', o.decision?.quality_guarantee, 'good'),
      m('Levers', (o.decision?.levers || []).join(', ') || 'none'), m('Excluded', (o.excluded || []).length)], next: o.note ?? null }),
  route_replay_savings: (o) => ({ headline: `Routed replay saves ${money(o.saving_usd)} (${pct(o.saving_pct)})`,
    metrics: [m('As billed', money(o.as_billed_estimate_usd)), m('Routed', money(o.routed_usd), 'good'), m('Rows', `${o.records_priced} priced, ${o.records_skipped} skipped`),
      ...Object.entries(o.saving_by_lever_usd || {}).slice(0, 3).map(([k, v]) => m(k, money(v)))] }),
  route_fleet_mix: (o) => ({ headline: `Fleet ${o.horizon_days}d: ${money(o.before_usd)} \u2192 ${money(o.after_usd)} (save ${pct(o.saving_pct)})`,
    metrics: (o.classes || []).slice(0, 5).map((c) => m(c.class, `${money(c.daily_before_usd)} \u2192 ${money(c.daily_after_usd)}/day`)) }),
  route_switch_penalty: (o) => ({ headline: o.recommendation || o.status, metrics: [m('Break-even turns', o.break_even_turns), m('Stay (warm)', money(o.per_turn?.stay_warm_usd)), m('Switch first turn', money(o.per_turn?.switch_first_turn_cold_usd))] }),
  route_cascade_breakeven: (o) => ({ headline: o.expected_per_request_usd ? `Cascade ${o.worth_it ? 'saves' : 'costs more'}: ${money(o.expected_per_request_usd)}/req` : `Needs acceptance \u2265 ${o.break_even_acceptance_rate}`,
    metrics: [m('Break-even acceptance', o.break_even_acceptance_rate), m('Cheap', money(o.per_request?.cheap_usd)), m('Strong', money(o.per_request?.strong_usd)), m('Saving/req', money(o.saving_per_request_usd), 'good')] }),
  route_shadow_eval_plan: (o) => ({ headline: `${o.samples_per_model} samples per model, ${money(o.cost?.total_usd)}, payback ${o.payback_days ?? '\u2014'} days`, metrics: [m('Decision rule', o.decision_rule)] }),
  route_same_weights_failover: (o) => ({ headline: `${(o.chain || []).length} channels, cheapest ${o.chain?.[0]?.channel ?? '\u2014'}`, metrics: (o.chain || []).slice(0, 4).map((c) => m(`#${c.order} ${c.channel}`, money(c.total_usd))) }),
  route_deadline_tiering: (o) => ({ headline: o.pick ? `${o.pick.model} ${o.pick.tier} @ ${o.pick.channel}: ${money(o.pick.total_usd)}` : o.status, metrics: [] }),
  route_context_split_vs_switch: (o) => ({ headline: `Best: ${o.recommendation ?? '\u2014'}`, metrics: (o.options || []).slice(0, 4).map((x) => m(x.option, `${money(x.total_usd)} (${x.calls} call${x.calls > 1 ? 's' : ''})`)) }),
  route_output_budget_guard: (o) => ({ headline: `Budget ${money(o.budget_usd)} per request`, metrics: (o.models || []).slice(0, 5).map((x) => m(x.model, x.recommended_max_tokens ? `max_tokens ${x.recommended_max_tokens}` : x.issue, x.fits_requested_output === false ? 'warn' : 'neutral')) }),
  route_compile_policy: (o) => ({ headline: `Route of ${(o.order || []).length} models compiled`, metrics: (o.order || []).slice(0, 5).map((x, i) => m(`#${i + 1}`, x.model)) }),
};

/** Generic fallback: status plus the first money-like fields. */
function generic(o) {
  const metrics = [];
  const walk = (obj, path = '') => {
    for (const [k, v] of Object.entries(obj || {})) {
      if (metrics.length >= 5) return;
      if (v && typeof v === 'object' && !Array.isArray(v) && path.split('.').length < 2) walk(v, path ? `${path}.${k}` : k);
      else if (/(_usd|saving|cost|verdict|status|expected)$/.test(k) && (typeof v === 'string' || typeof v === 'number') && k !== 'status') metrics.push(m(k.replace(/_/g, ' '), /_usd$/.test(k) ? money(v) : v));
    }
  };
  walk(o);
  return { headline: `${o.status || 'OK'}${o.resolution?.resolved_id ? ` \u00b7 ${o.resolution.resolved_id}` : ''}`, metrics };
}

export function keyInfo(tool, out) {
  if (!out || typeof out !== 'object') return { headline: 'No result', metrics: [], next: null, tone: 'warn' };
  let k; try { k = (SPECIFIC[tool] || SPECIFIC[out.resolved_tool] || generic)(out); } catch { k = generic(out); }
  const failed = /ERROR|NOT_IN_LEDGER|INVALID|UNKNOWN|NEEDS_|NO_/.test(String(out.status || ''));
  return { headline: k.headline, metrics: (k.metrics || []).slice(0, 8), next: k.next ?? null, tone: failed ? 'warn' : 'neutral' };
}
/** Plain text for MCP clients that only render text content. */
export function keyInfoText(k) {
  return [k.headline, ...k.metrics.map((x) => `\u2022 ${x.label}: ${x.value}`), ...(k.next ? [`Next: ${k.next}`] : [])].join('\n');
}
