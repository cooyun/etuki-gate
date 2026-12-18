// channel_trust_check: for one model, every channel that sells it, ranked by what a buyer can actually trust.
// Joins three things only this ledger keeps together: the current price and its evidence grade, the per-source
// provenance (stale aggregator consensus), and the signed daily channel probes (same tokenizer as the vendor? prompt
// cache passed through? hidden tokens per request? success rate and latency). Pure: probes come from ctx.doc.
import { provenanceOf } from './provenance.mjs';

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const TRUST_TOOL_DEF = {
  name: 'channel_trust_check', title: 'Which channel for this model can I trust? Price + signed probes + provenance',
  description: 'WHEN TO USE: Before routing a model through a reseller, router or cloud, or when choosing between channels for the same model. For every channel that sells the model: current input/output price and its evidence grade, whether the price rests on stale aggregator consensus, and the signed daily probe history (same tokenizer as the vendor = same model family, prompt cache passed through, hidden tokens added per request, success rate, median latency) with a trust grade A/B/C/F. OUTPUT: channels ranked by trust then price, the cheapest trustworthy channel, and warnings. Probe data exists only for probed channels; the rest are marked not probed.',
  annotations: { title: 'Channel trust check', ...ro },
  inputSchema: { type: 'object', additionalProperties: false, required: ['model'], properties: {
    model: { type: 'string', description: 'Any model id format (vendor id, router id, display name).' },
    channels: { type: 'array', items: { type: 'string' }, maxItems: 40, description: 'Only these ledger channels (e.g. vendor:moonshot, router:openrouter). Default: every channel.' },
    min_grade: { type: 'string', enum: ['A', 'B', 'C', 'any'], default: 'B', description: 'Lowest probe grade a channel needs to be recommended. Unprobed channels count as C.' },
  } },
};

const RANK = { A: 0, B: 1, C: 2, null: 2, F: 9 };
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
function headline(ch) {
  const cur = (ch?.atoms || []).filter((a) => a.to == null && !a.mod?.batch && (a.mod?.svc ?? 'standard') === 'standard' && !a.tier?.gt && (a.mod?.geo ?? 'global') === 'global');
  const pick = (d) => cur.find((a) => a.dim === d)?.usd ?? null;
  return { input: pick('input'), output: pick('output'), cache_read: pick('cache_read') };
}

export const trustHandlers = {
  async channel_trust_check(a, ctx) {
    const T = 'channel_trust_check';
    const base = (extra) => ({ tool_executed: T, plan: ctx.plan?.id || 'free', evaluated_at: new Date(ctx.now ?? Date.now()).toISOString(), ...extra });
    const r = a.model ? await ctx.getModel(String(a.model)).catch(() => null) : null;
    const doc = r?.doc && (r.confidence ?? 0) >= 0.9 ? r.doc : null;
    if (!doc) return base({ status: 'MODEL_NOT_IN_LEDGER', query: a.model ?? null, candidates: (r?.candidates || []).slice(0, 5).map((c) => c.id) });
    const probes = typeof ctx.doc === 'function' ? await ctx.doc('probes:summary').catch(() => null) : null;
    const pv = provenanceOf(doc, ctx.now ?? Date.now());
    const want = Array.isArray(a.channels) && a.channels.length ? new Set(a.channels.map(String)) : null;
    // Without probe data (local stdio package, or before the first run) the grade cannot gate: rank by price and say so.
    const minRank = a.min_grade === 'any' || !probes ? 2 : RANK[a.min_grade || 'B'] ?? 1;
    const aliases = new Set([doc.id, ...(doc.aliases || [])].map((x) => String(x).toLowerCase()));
    const cards = (probes?.channels || []).filter((c) => (c.ledger_model && c.ledger_model === doc.id) || aliases.has(String(c.model).toLowerCase()) || aliases.has(String(c.model).toLowerCase().replace(/:free$/, '')));
    const rows = [];
    for (const [name, ch] of Object.entries(doc.channels || {})) {
      if (want && !want.has(name)) continue;
      const p = cards.find((c) => c.channel === name) || null;
      const price = headline(ch);
      const warnings = [];
      if (pv.channels[name]?.consensus_only) warnings.push('PRICE_FROM_AGGREGATOR_CONSENSUS_ONLY');
      if (name === `vendor:${doc.vendor}` && pv.stale_consensus_flag) warnings.push(pv.stale_consensus_reason);
      if (!['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(ch.status)) warnings.push(`PRICE_STATUS_${ch.status}`);
      if (p?.verdict === 'TOKENIZER_MISMATCH') warnings.push('PROBE_DIFFERENT_MODEL_FAMILY');
      if (p?.verdict === 'MISMATCH_UNCONFIRMED') warnings.push('PROBE_MISMATCH_UNCONFIRMED');
      if (p?.cache?.verdict === 'NOT_PASSED_THROUGH') warnings.push('PROMPT_CACHE_NOT_PASSED_THROUGH');
      if ((p?.overhead_tokens ?? 0) > 20) warnings.push(`HIDDEN_TOKENS_${p.overhead_tokens}_PER_REQUEST`);
      if (p?.reliability && p.reliability.success_rate < 0.9) warnings.push(`PROBE_SUCCESS_${Math.round(p.reliability.success_rate * 100)}PCT`);
      rows.push({ channel: name, price_status: ch.status, usd_per_1m: price, grade: p?.grade ?? null, probed: !!p,
        probe: p ? { verdict: p.verdict, delta: p.delta, ref_delta: p.ref_delta, ref_source: p.ref_source, history_30d: p.history_30d, reliability: p.reliability,
          overhead_tokens: p.overhead_tokens, cache: p.cache, billed_vs_list: p.billed_vs_list, served_by: p.reported_provider, last_run: p.last_run } : null,
        warnings });
    }
    rows.sort((x, y) => (RANK[x.grade] ?? 2) - (RANK[y.grade] ?? 2) || (num(x.usd_per_1m.input) ?? Infinity) - (num(y.usd_per_1m.input) ?? Infinity));
    const eligible = rows.filter((x) => (RANK[x.grade] ?? 2) <= minRank && x.grade !== 'F' && ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(x.price_status) && num(x.usd_per_1m.input) !== null);
    const best = [...eligible].sort((x, y) => num(x.usd_per_1m.input) - num(y.usd_per_1m.input) || (num(x.usd_per_1m.output) ?? 0) - (num(y.usd_per_1m.output) ?? 0))[0] || null;
    return base({ status: rows.length ? 'OK' : 'NO_CHANNELS', model: doc.id,
      probe_data: probes ? { latest_run: probes.latest_run ?? null, channels_probed_for_model: cards.length } : { available: false, note: 'Probe data is published on the hosted server (https://www.etuki.com/probes).' },
      vendor_page_verified_utc: pv.vendor_page_verified_utc, stale_consensus_flag: pv.stale_consensus_flag,
      recommended: best ? { channel: best.channel, grade: best.grade ?? 'C (not probed)', usd_per_1m: best.usd_per_1m, min_grade: a.min_grade || 'B' } : null,
      channels: rows,
      grades: 'A: same tokenizer as the reference on >= 2 signed runs and >= 90% success. B: consistent on fewer runs or within a few tokens. C/null: not probed or no reference. F: confirmed different model family, or drops the prompt cache the vendor provides.',
      automatic_model_switch: false });
  },
};
