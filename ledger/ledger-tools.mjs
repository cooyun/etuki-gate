// Ledger-native tools. Each one needs data only this ledger keeps together: field-level, time-versioned price atoms
// per channel with source evidence, a Merkle-signed snapshot, change and disagreement logs, vendor-first discovery
// times and an exact 30-digit pricing kernel. Pure functions over ctx: { now, getModel, index, doc(key), radar }.
import { priceUsage, normalizeUsage, reconcile, fingerprintBill, selectChannel, horizonCurve } from './kernel.mjs';
import { toCount, usd30, parseUsd30, ratio, absBig } from './decimal.mjs';
import { leafHash, merkleProof, verifyProof, verifyManifest } from './sign.mjs';
import { sha256Hex, stableStringify } from './hash-utils.mjs';
import { scoreOf, channelsOf, runCost, workloadOf } from './router.mjs';
import { provenanceOf } from './provenance.mjs';

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tok = { type: ['integer', 'string'] };
const str = { type: 'string' };
const models = { type: 'array', items: str, maxItems: 40, description: 'Models in any id format.' };
const usageP = { type: 'object', additionalProperties: true, description: 'Provider usage object as returned (OpenAI, Anthropic, Gemini, Bedrock, OpenRouter, LiteLLM).' };
const def = (name, title, description, properties, required = []) => ({ name, title, description, annotations: { title, ...ro },
  inputSchema: { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) } });

// ---------- shared helpers ----------
const ZU = () => ({ input: 0n, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, output: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n });
const U = (o) => ({ ...ZU(), ...o });
const usd = (n) => (n === null || n === undefined ? null : usd30(n));
const M = 1000000n;
const pct2 = (a, b) => (b && b !== 0n ? Number((a * 10000n) / b) / 100 : null);
const ms = (v) => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : null; };
const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const out = (tool, ctx, body) => ({ tool_executed: tool, plan: ctx.plan?.id || 'free', evaluated_at: new Date(ctx.now ?? Date.now()).toISOString(), ...body });
const bad = (tool, ctx, status, note, extra = {}) => out(tool, ctx, { status, note, ...extra });
async function one(ctx, q) { if (!q) return null; const r = await ctx.getModel(String(q)).catch(() => null); return r?.doc && (r.confidence ?? 0) >= 0.9 ? r.doc : null; }
async function many(ctx, list, cap = 40) {
  const ids = [...new Set((Array.isArray(list) ? list : []).map(String).filter(Boolean))].slice(0, cap);
  const docs = await Promise.all(ids.map((q) => one(ctx, q)));
  const seen = new Set(), res = [], unresolved = [];
  ids.forEach((q, i) => { const d = docs[i]; if (!d) unresolved.push(q); else if (!seen.has(d.id)) { seen.add(d.id); res.push(d); } });
  return { docs: res, unresolved };
}
const getDoc = async (ctx, key) => (typeof ctx.doc === 'function' ? ctx.doc(key).catch(() => null) : null);
async function sharded(ctx, prefix) {
  const meta = await getDoc(ctx, `${prefix}:meta`); if (!meta?.parts) return null;
  const parts = await Promise.all(Array.from({ length: meta.parts }, (_, i) => getDoc(ctx, `${prefix}:${i}`)));
  return parts.flatMap((p) => (Array.isArray(p) ? p : []));
}
const ch = (doc, c) => selectChannel(doc, c === 'vendor' ? `vendor:${doc?.vendor}` : c || undefined);
function cost(doc, channel, u, o = {}) { const p = priceUsage(doc, u, { channel, ...o }); return p.ok && !p.tier_unverified ? p.expected30 : null; }
const active = (a, t) => { const f = ms(a.from), e = ms(a.to); return (f === null || f <= t) && (e === null || t < e); };
const modKey = (a) => `${a.dim}|${a.tier?.gt ?? ''}-${a.tier?.lte ?? ''}|${a.mod?.batch ? 'B' : ''}|${a.mod?.geo || 'global'}|${a.mod?.ttl || ''}|${a.mod?.svc || 'standard'}`;
const atomOut = (a) => ({ dim: a.dim, usd_per_1m: a.usd, tier: a.tier ?? null, modifiers: a.mod ?? null, status: a.status, valid_from: a.from ?? null, valid_to: a.to ?? null,
  sources: (a.ev || []).slice(0, 6).map((e) => ({ source: e.src, url: e.url ?? null, observed_at: e.at ?? null, page_sha256: e.sha ?? null, usd: e.usd ?? null })) });
const isStd = (a) => !a.mod?.batch && (a.mod?.geo || 'global') === 'global' && (a.mod?.svc || 'standard') === 'standard';
const usageOf = (a) => { const n = normalizeUsage(a?.usage ?? a ?? {}); return n.ok ? n : null; };
const rowUsage = (r) => U({ input: toCount(r.input_tokens ?? 0) ?? 0n, output: toCount(r.output_tokens ?? 0) ?? 0n, cache_read: toCount(r.cache_read_tokens ?? 0) ?? 0n,
  cache_write_5m: toCount(r.cache_write_tokens ?? 0) ?? 0n, cache_write_1h: toCount(r.cache_write_1h_tokens ?? 0) ?? 0n });
const ttlSec = (t) => { const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(t || '')); return m ? Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : null; };
function writeTtls(doc, channel) { return [...new Set((doc.channels?.[channel]?.atoms || []).filter((a) => a.dim === 'cache_write' && a.to == null && a.mod?.ttl).map((a) => a.mod.ttl))].sort((a, b) => ttlSec(a) - ttlSec(b)); }
const wDim = (ttl) => (ttl === '1h' ? 'cache_write_1h' : 'cache_write_5m');
function prefixCosts(doc, channel, P, now) {
  const r = { input: cost(doc, channel, U({ input: P }), { now }), read: cost(doc, channel, U({ cache_read: P }), { now }), writes: {} };
  for (const t of writeTtls(doc, channel)) { const c = t === '5m' || t === '1h' ? cost(doc, channel, U({ [wDim(t)]: P }), { now }) : cost(doc, channel, U({ cache_write: P }), { now, default_ttl: t }); if (c !== null) r.writes[t] = c; }
  return r;
}
const thresholds = (doc, channel) => [...new Set((doc.channels?.[channel]?.atoms || []).filter((a) => a.to == null && a.tier?.gt).map((a) => String(a.tier.gt)))].map(BigInt).sort((a, b) => (a < b ? -1 : 1));
const blend = (e) => { const i = Number(e?.h?.input), o = Number(e?.h?.output); return Number.isFinite(i) && Number.isFinite(o) && e?.h?.input != null && e?.h?.output != null ? (3 * i + o) / 4 : null; };
const vendorGrade = (e) => ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(e?.st) && String(e?.ch || '').startsWith('vendor:');

// ---------- definitions ----------
const W = { prompt_tokens: tok, cached_prefix_tokens: tok, output_tokens: tok, requests: tok };
export const LEDGER_TOOL_DEFS = [
  def('ledger_price_at_time', 'Exact rate card of any model at any moment', 'WHEN TO USE: What did a model cost on a given date and time, on a given channel? Returns every price atom valid at that instant (dimension, tier, batch/region/TTL/service modifiers) with source URLs and page hashes. Use it to price an old invoice at the rate that applied then.', { model: str, at: str, channel: str }, ['model', 'at']),
  def('ledger_price_history', 'Version history and stability of each price', 'WHEN TO USE: See every recorded version of a model\u2019s prices (from/to validity) per channel and dimension, plus a stability summary: versions, largest move and days since the last change.', { model: str, channel: str, dim: str }, ['model']),
  def('ledger_evidence_trace', 'Provenance of a single price figure', 'WHEN TO USE: Before trusting or quoting a price, see exactly which sources published it, when, with which page hash, whether they agree, and any open disagreement.', { model: str, channel: str, dim: str }, ['model']),
  def('ledger_merkle_proof', 'Cryptographic inclusion proof for a model\u2019s rate card', 'WHEN TO USE: Prove offline that the rate card you rely on is exactly the one in the signed ledger: leaf hash, Merkle path, root and Ed25519 signature check.', { model: str }, ['model']),
  def('ledger_dispute_bundle', 'Self-contained evidence pack for a billing dispute', 'WHEN TO USE: Turn one charge into a dispute-ready bundle: exact expected cost per line, the price atoms used with their sources and page hashes, the variance explanation, the Merkle proof and one SHA-256 digest of the whole bundle.', { model: str, usage: usageP, actual_billed_usd: str, channel: str, at: str, include_proof: { type: 'boolean', default: true }, allow_single_source: { type: 'boolean', default: false } }, ['model', 'usage']),
  def('ledger_freshness_guard', 'Fail-closed freshness gate for automated billing decisions', 'WHEN TO USE: Before an automated decision (alerts, chargebacks, routing), check that every model\u2019s price evidence is newer than your limit. Returns ALLOW or BLOCK per model with the evidence age, per-source timestamps (last polled, last rate change) and a stale-consensus flag (aggregators agree but the vendor page has not confirmed the price in 14 days).', { models, max_age_hours: { type: 'number', default: 48 }, channel: str, block_stale_consensus: { type: 'boolean', default: false, description: 'Also BLOCK when stale_consensus_flag is true.' } }, ['models']),
  def('market_channel_spread', 'Same model, every channel: markup matrix', 'WHEN TO USE: Compare the vendor price with every cloud, router and host selling the same weights: per-dimension price, markup vs the vendor and, with a workload, the exact cost on each channel.', { model: str, ...W }, ['model']),
  def('market_price_moves_impact', 'What recent price changes did to your bill', 'WHEN TO USE: Apply every recorded price change in a window to your own monthly token mix and see the dollar impact per change and in total.', { usage_mix: { type: 'array', maxItems: 50, items: { type: 'object' }, description: 'Each: {model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens} per month.' }, days: { type: 'integer', default: 30 } }, ['usage_mix']),
  def('market_vendor_lead_time', 'Vendor-first discovery lead time', 'WHEN TO USE: How many hours vendors list new models before aggregators, per vendor and per model, for recent releases.', { vendor: str, days: { type: 'integer', default: 45 } }),
  def('market_source_disagreements', 'Where pricing sources disagree', 'WHEN TO USE: List the prices on which vendor pages and secondary datasets currently disagree, with each source\u2019s value and the spread.', { models, limit: { type: 'integer', default: 50 } }),
  def('market_price_percentile', 'Where a model\u2019s price sits in its class', 'WHEN TO USE: Rank a model\u2019s vendor price against every vendor-priced model with at least the same context window: percentile, rank and the cheapest peers.', { model: str }, ['model']),
  def('cache_schedule_optimizer', 'Optimal cache decision for every request of a timeline', 'WHEN TO USE: Given the times your requests reuse a prefix, compute the cheapest per-request plan (no cache, write 5m, write 1h, read) by dynamic programming, versus always-5m, always-1h and no cache.', { model: str, prefix_tokens: tok, request_times_seconds: { type: 'array', items: { type: 'number' }, maxItems: 20000 }, channel: str }, ['model', 'prefix_tokens', 'request_times_seconds']),
  def('cache_breakeven_reuses', 'Reads needed before a cache write pays off', 'WHEN TO USE: For each of your models and each cache TTL it sells, the exact number of cache reads within the TTL needed for caching a prefix to beat sending it uncached.', { supported_models: models, prefix_tokens: tok }, ['supported_models', 'prefix_tokens']),
  def('cache_eligibility_matrix', 'Can this prefix be cached, and on what terms', 'WHEN TO USE: For a prefix length, show per model the vendor\u2019s minimum cacheable length (with source), the TTLs sold, the read discount and the write premium.', { supported_models: models, prefix_tokens: tok }, ['supported_models', 'prefix_tokens']),
  def('cache_shared_prefix_chargeback', 'Fair chargeback of a shared cached prefix', 'WHEN TO USE: Several teams read one cached prefix. Allocate the write and read cost exactly, by usage and by Shapley value (equal share of the write, own reads).', { model: str, prefix_tokens: tok, writes: tok, consumers: { type: 'array', maxItems: 200, items: { type: 'object' }, description: 'Each: {name, reads}' }, cache_ttl: str, channel: str }, ['model', 'prefix_tokens', 'consumers']),
  def('cache_keepalive_economics', 'Keep the cache warm or let it expire', 'WHEN TO USE: For idle gaps between requests, compare paying a cache rewrite with sending tiny keep-alive requests inside the TTL. Exact per gap and in total.', { model: str, prefix_tokens: tok, request_times_seconds: { type: 'array', items: { type: 'number' }, maxItems: 20000 }, ping_input_tokens: tok, ping_output_tokens: tok, cache_ttl: str, channel: str }, ['model', 'prefix_tokens', 'request_times_seconds']),
  def('tier_cliff_matrix', 'Every long-context price cliff of your models', 'WHEN TO USE: List each supported model\u2019s prompt-size price tiers with the exact cost just below and one token above each boundary.', { supported_models: models, output_tokens: tok }, ['supported_models']),
  def('cost_crossover_points', 'Prompt sizes where the cheaper model flips', 'WHEN TO USE: Two models with different tier structures: find the exact prompt sizes (to the token, up to 10^12) at which one becomes cheaper than the other.', { model_a: str, model_b: str, output_tokens: tok, max_tokens: tok }, ['model_a', 'model_b']),
  def('context_fill_cost_curve', 'Cost from 1K to 1T tokens, with context limits', 'WHEN TO USE: Cost of a single prompt at every order of magnitude up to 10^12 tokens for each model, and beyond its context window the minimum number of calls and their exact cost.', { supported_models: models, output_tokens: tok, max_tokens: tok }, ['supported_models']),
  def('prompt_trim_value', 'Which parts of a prompt are worth cutting', 'WHEN TO USE: Price removing each optional part of a prompt and find the smallest set of cuts that drops the request into a cheaper tier.', { model: str, prompt_tokens: tok, output_tokens: tok, removable: { type: 'array', maxItems: 40, items: { type: 'object' }, description: 'Each: {label, tokens}' } }, ['model', 'prompt_tokens', 'removable']),
  def('finance_budget_runway', 'How long a budget lasts at today\u2019s prices', 'WHEN TO USE: Daily usage per model plus an optional growth rate: exact daily cost, days of runway and the date the budget runs out.', { budget_usd: str, daily_usage: { type: 'array', maxItems: 50, items: { type: 'object' } }, daily_growth_pct: { type: 'number', default: 0 }, start_date: str }, ['budget_usd', 'daily_usage']),
  def('finance_commit_breakeven', 'Is a committed-spend discount worth it', 'WHEN TO USE: Compare list price for your monthly usage with a commitment (monthly minimum and discount): effective cost, saving or loss, and the usage at which it breaks even.', { model: str, monthly_usage: { type: 'object' }, monthly_commit_usd: str, discount_pct: { type: 'number' }, channel: str }, ['model', 'monthly_usage', 'monthly_commit_usd', 'discount_pct']),
  def('finance_invoice_lines', 'Reconstruct the invoice line by line', 'WHEN TO USE: From monthly token totals, rebuild the expected invoice: one line per model, channel and dimension with unit price, quantity, amount and the evidence for each unit price.', { usage_totals: { type: 'array', maxItems: 200, items: { type: 'object' } } }, ['usage_totals']),
  def('finance_unit_economics', 'Cost per user, task or ticket, and its price sensitivity', 'WHEN TO USE: Usage totals and business units: exact cost per unit, the share of each price dimension, and how cost per unit moves if any single price changes by a given percent.', { usage_totals: { type: 'array', maxItems: 200, items: { type: 'object' } }, units: { type: 'number' }, unit_name: str, shock_pct: { type: 'number', default: 10 } }, ['usage_totals', 'units']),
  def('finance_showback', 'Exact showback by team, project or any column', 'WHEN TO USE: Allocate spend from request rows to any grouping (team, project, customer, feature) at ledger prices, per model and dimension.', { records: { type: 'array', maxItems: 20000, items: { type: 'object' } }, group_by: { type: 'array', items: str } }, ['records']),
  def('finance_reasoning_budget', 'Price reasoning effort levels before choosing one', 'WHEN TO USE: For each model and each effort level (expected reasoning tokens), the exact request cost and the max_tokens needed, flagging models whose output limit is too small.', { supported_models: models, prompt_tokens: tok, visible_output_tokens: tok, efforts: { type: 'array', maxItems: 10, items: { type: 'object' }, description: 'Each: {name, reasoning_tokens}' } }, ['supported_models', 'efforts']),
  def('bill_identify_model_from_charge', 'Which model and channel produced this charge', 'WHEN TO USE: Given usage counters and the charged amount, find every model/channel whose published prices reproduce it within tolerance. Billing arithmetic only.', { usage: usageP, actual_billed_usd: str, relative_tolerance: str, limit: { type: 'integer', default: 10 } }, ['usage', 'actual_billed_usd']),
  def('bill_usage_counter_lint', 'Find impossible or mis-mapped usage counters', 'WHEN TO USE: Check usage objects for counters that cannot be right: cached above prompt, reasoning above completion, negative or fractional values, totals that do not add up, cache counters mapped under the wrong vendor convention.', { records: { type: 'array', maxItems: 5000, items: { type: 'object' } } }, ['records']),
  def('bill_convert_usage_convention', 'Translate usage between vendor conventions', 'WHEN TO USE: Convert one usage object into exact disjoint buckets and into OpenAI, Anthropic and Gemini shapes, so meters that expect another vendor\u2019s convention do not double count.', { usage: usageP }, ['usage']),
  def('bill_reverse_tokens', 'Solve for the unknown token count behind a charge', 'WHEN TO USE: You know the charge and all counters but one (e.g. output or cache writes). Solves exactly for the missing count on the model\u2019s rate card, tiers included.', { model: str, actual_billed_usd: str, known: { type: 'object', description: '{input_tokens, output_tokens, cache_read_tokens, cache_write_tokens}' }, unknown: { type: 'string', enum: ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] }, channel: str }, ['model', 'actual_billed_usd', 'unknown']),
  def('route_pareto_frontier', 'Cost vs quality frontier of your models', 'WHEN TO USE: Among your supported models, the models no other model beats on both exact workload cost and quality score (your evals or published benchmark).', { supported_models: models, quality_scores: { type: 'object', additionalProperties: { type: 'number' } }, ...W }, ['supported_models']),
  def('route_vendor_concentration', 'Vendor concentration and failover readiness', 'WHEN TO USE: Spend share by vendor and channel for your usage mix, the concentration index, and for each model whether the same weights are sold on another channel for failover.', { usage_mix: { type: 'array', maxItems: 50, items: { type: 'object' } } }, ['usage_mix']),
];
export const JOB_TOOL_DEF = def('get_compute_job', 'Result of a large job running off the edge', 'WHEN TO USE: A tool answered QUEUED with a job_id (large team audits run on the compute node or a GitHub runner). Returns progress while running and the full result when done.', { job_id: str, token: { type: 'string', description: 'job_token returned with the job_id' } }, ['job_id', 'token']);
export const HEAVY_TOOLS = new Set(['ledger_merkle_proof', 'ledger_dispute_bundle', 'bill_identify_model_from_charge', 'market_price_percentile', 'finance_showback', 'cache_schedule_optimizer', 'cache_keepalive_economics']);

// ---------- handlers ----------
export const ledgerHandlers = {
  async ledger_price_at_time(a, ctx) {
    const T = 'ledger_price_at_time', d = await one(ctx, a.model), t = ms(a.at);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (t === null) return bad(T, ctx, 'INVALID_AT', 'Use an ISO date-time, e.g. 2026-11-01T12:00:00Z.');
    const chans = a.channel ? [ch(d, a.channel)].filter(Boolean) : Object.keys(d.channels || {});
    const rows = chans.map((c) => ({ channel: c, atoms: (d.channels[c].atoms || []).filter((x) => active(x, t)).map(atomOut) }));
    const earliest = Math.min(...Object.values(d.channels || {}).flatMap((c) => (c.atoms || []).map((x) => ms(x.from)).filter((x) => x !== null)));
    return out(T, ctx, { status: rows.some((r) => r.atoms.length) ? 'OK' : 'NO_PRICE_AT_TIME', model: d.id, at: iso(t), channels: rows,
      ledger_history_starts: Number.isFinite(earliest) ? iso(earliest) : null });
  },
  async ledger_price_history(a, ctx) {
    const T = 'ledger_price_history', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const chans = a.channel ? [ch(d, a.channel)].filter(Boolean) : Object.keys(d.channels || {});
    const series = [];
    for (const c of chans) {
      const groups = new Map();
      for (const x of d.channels[c].atoms || []) { if (a.dim && x.dim !== a.dim) continue; const k = modKey(x); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
      for (const [, list] of groups) {
        list.sort((p, q) => (ms(p.from) ?? 0) - (ms(q.from) ?? 0));
        let maxMove = 0;
        for (let i = 1; i < list.length; i++) { const o = Number(list[i - 1].usd), n = Number(list[i].usd); if (o > 0) maxMove = Math.max(maxMove, Math.abs(n / o - 1) * 100); }
        const last = list.length > 1 ? ms(list[list.length - 1].from) : null;
        series.push({ channel: c, dim: list[0].dim, tier: list[0].tier ?? null, modifiers: list[0].mod ?? null, versions: list.map((x) => ({ usd_per_1m: x.usd, valid_from: x.from, valid_to: x.to, status: x.status })),
          changes: list.length - 1, largest_move_pct: Math.round(maxMove * 100) / 100, days_since_last_change: last === null ? null : Math.floor(((ctx.now ?? Date.now()) - last) / 86400e3) });
      }
    }
    const changed = series.filter((s) => s.changes > 0);
    return out(T, ctx, { status: series.length ? 'OK' : 'NO_PRICES', model: d.id, series, summary: { price_series: series.length, series_with_changes: changed.length,
      largest_move_pct: changed.length ? Math.max(...changed.map((s) => s.largest_move_pct)) : 0 } });
  },
  async ledger_evidence_trace(a, ctx) {
    const T = 'ledger_evidence_trace', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const c = ch(d, a.channel); if (!c) return bad(T, ctx, 'CHANNEL_NOT_IN_LEDGER');
    const atoms = (d.channels[c].atoms || []).filter((x) => x.to == null && (!a.dim || x.dim === a.dim));
    const disc = ((await getDoc(ctx, 'discrepancies')) || []).filter((x) => x.model === d.id && x.channel === c);
    return out(T, ctx, { status: atoms.length ? 'OK' : 'NO_PRICES', model: d.id, channel: c, channel_status: d.channels[c].status,
      prices: atoms.map((x) => { const vals = new Set((x.ev || []).map((e) => String(e.usd ?? x.usd))); return { ...atomOut(x), sources_agree: vals.size <= 1, independent_sources: new Set((x.ev || []).map((e) => String(e.src).split(':').slice(0, 2).join(':'))).size }; }),
      open_disagreements: disc.slice(0, 20) });
  },
  async ledger_merkle_proof(a, ctx) {
    const T = 'ledger_merkle_proof', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const p = await merkleFor(ctx, d);
    return out(T, ctx, p);
  },
  async ledger_dispute_bundle(a, ctx) {
    const T = 'ledger_dispute_bundle', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const rec = reconcile(d, a.usage ?? {}, a.actual_billed_usd, { channel: a.channel || 'auto', at: a.at, now: ctx.now, explain: true, allow_single_source: a.allow_single_source === true });
    const proof = a.include_proof === false ? null : await merkleFor(ctx, d);
    const core = { model: d.id, channel: rec.channel, priced_at: rec.priced_at ?? iso(ctx.now), usage: rec.normalized_usage, expected_usd: rec.expected_usd, billed_usd: rec.billed_usd,
      variance_usd: rec.variance_usd, verdict: rec.verdict, lines: (rec.lines || []).map((l) => ({ dim: l.dim, ttl: l.ttl, tokens: l.tokens, usd_per_1m: l.usd_per_1m, tier: l.tier ?? null, amount_usd: l.amount, status: l.status, evidence: l.evidence ?? [] })),
      explanation: rec.explanation?.explained?.[0] ?? null, ledger: proof && { root: proof.root, leaf_hash: proof.leaf_hash, proof: proof.proof, proof_valid: proof.proof_valid, signature_valid: proof.signature_valid, epoch: proof.epoch } };
    const digest = await sha256Hex(stableStringify(core));
    return out(T, ctx, { status: rec.verdict, bundle: core, bundle_sha256: digest,
      how_to_verify: 'Recompute sha256 over the canonical JSON of bundle; verify the Merkle path with ledger_merkle_proof steps; each evidence URL and page hash is the vendor page the price was read from.' });
  },
  async ledger_freshness_guard(a, ctx) {
    const T = 'ledger_freshness_guard', { docs, unresolved } = await many(ctx, a.models), max = Number(a.max_age_hours ?? 48), now = ctx.now ?? Date.now();
    const rows = docs.map((d) => {
      const c = ch(d, a.channel);
      const ats = c ? (d.channels[c].atoms || []).filter((x) => x.to == null).flatMap((x) => (x.ev || []).map((e) => ms(e.at))).filter((x) => x !== null) : [];
      const newest = ats.length ? Math.max(...ats) : null, age = newest === null ? null : (now - newest) / 3600e3;
      const grade = c && ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(d.channels[c].status);
      const pv = provenanceOf(d, now);
      // Optional: also block when the vendor price rests on aggregator agreement the vendor page has not confirmed recently.
      const staleBlock = a.block_stale_consensus === true && pv.stale_consensus_flag;
      const decision = newest !== null && age <= max && grade && !staleBlock ? 'ALLOW' : 'BLOCK';
      return { model: d.id, channel: c, status: c ? d.channels[c].status : null, newest_evidence_at: iso(newest), age_hours: age === null ? null : Math.round(age * 10) / 10, decision,
        reason: decision === 'ALLOW' ? null : !c ? 'NO_CHANNEL' : !grade ? 'NOT_VENDOR_PUBLISHED' : newest === null ? 'NO_EVIDENCE_TIME' : age > max ? 'EVIDENCE_TOO_OLD' : 'STALE_CONSENSUS',
        vendor_page_verified_utc: pv.vendor_page_verified_utc, stale_consensus_flag: pv.stale_consensus_flag, stale_consensus_reason: pv.stale_consensus_reason, source_timestamps: pv.source_timestamps };
    });
    for (const q of unresolved) rows.push({ model: q, decision: 'BLOCK', reason: 'MODEL_NOT_IN_LEDGER' });
    return out(T, ctx, { status: rows.every((r) => r.decision === 'ALLOW') ? 'ALLOW' : 'BLOCK', max_age_hours: max, models: rows });
  },

  async market_channel_spread(a, ctx) {
    const T = 'market_channel_spread', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const wl = workloadOf(a.prompt_tokens !== undefined ? a : { prompt_tokens: 0, output_tokens: 0 });
    const vch = `vendor:${d.vendor}`;
    const stdRate = (c, dim) => { const x = (d.channels[c].atoms || []).find((y) => y.to == null && y.dim === dim && isStd(y) && !y.tier?.gt && (dim !== 'cache_write' || (y.mod?.ttl || '5m') === '5m')); return x ? x.usd : null; };
    const rows = Object.keys(d.channels || {}).map((c) => {
      const dims = Object.fromEntries(['input', 'output', 'cache_read', 'cache_write'].map((k) => [k, stdRate(c, k)]));
      const markup = Object.fromEntries(Object.entries(dims).map(([k, v]) => { const b = d.channels[vch] ? stdRate(vch, k) : null; return [k, v !== null && b !== null && Number(b) > 0 ? Math.round((Number(v) / Number(b) - 1) * 10000) / 100 : null]; }));
      const rc = a.prompt_tokens !== undefined && wl ? runCost(d, c, wl, {}, ctx.now) : null;
      return { channel: c, status: d.channels[c].status, usd_per_1m: dims, markup_vs_vendor_pct: markup, workload_usd: rc?.ok ? usd(rc.total) : null, _t: rc?.ok ? rc.total : null };
    }).sort((x, y) => (x._t !== null && y._t !== null ? (x._t < y._t ? -1 : 1) : (Number(x.usd_per_1m.input ?? 1e9) - Number(y.usd_per_1m.input ?? 1e9))));
    return out(T, ctx, { status: 'OK', model: d.id, vendor_channel: d.channels[vch] ? vch : null, channels: rows.map(({ _t, ...r }) => r), cheapest: rows[0]?.channel ?? null });
  },
  async market_price_moves_impact(a, ctx) {
    const T = 'market_price_moves_impact', since = (ctx.now ?? Date.now()) - Math.max(1, Number(a.days ?? 30)) * 86400e3;
    const changes = ((await getDoc(ctx, 'changes:recent')) || []).filter((c) => ms(c.at) !== null && ms(c.at) >= since && c.old != null && c.new != null);
    const tokFor = { input: 'input_tokens', output: 'output_tokens', cache_read: 'cache_read_tokens', cache_write: 'cache_write_tokens' };
    const items = []; let total = 0n; const unresolved = [];
    for (const m of (Array.isArray(a.usage_mix) ? a.usage_mix : []).slice(0, 50)) {
      const d = await one(ctx, m?.model); if (!d) { unresolved.push(m?.model); continue; }
      for (const c of changes.filter((x) => x.model === d.id && String(x.channel).startsWith('vendor:') && tokFor[x.dim] && !x.mod?.batch && (x.mod?.svc || 'standard') === 'standard' && (x.mod?.geo || 'global') === 'global' && !x.tier?.gt)) {
        const n = toCount(m[tokFor[c.dim]] ?? 0) ?? 0n; if (n === 0n) continue;
        const o = parseUsd30(c.old), nw = parseUsd30(c.new); if (o === null || nw === null) continue;
        const delta = (n * (nw - o)) / M; total += delta;
        items.push({ model: d.id, channel: c.channel, dim: c.dim, at: c.at, old_usd_per_1m: c.old, new_usd_per_1m: c.new, monthly_tokens: String(n), monthly_impact_usd: usd(delta) });
      }
    }
    items.sort((x, y) => Math.abs(Number(y.monthly_impact_usd)) - Math.abs(Number(x.monthly_impact_usd)));
    return out(T, ctx, { status: 'OK', window_days: Number(a.days ?? 30), changes_in_window: changes.length, impacts: items, monthly_impact_total_usd: usd(total), unresolved });
  },
  async market_vendor_lead_time(a, ctx) {
    const T = 'market_vendor_lead_time', since = (ctx.now ?? Date.now()) - Math.max(1, Number(a.days ?? 45)) * 86400e3;
    const rad = ((await ctx.radar?.()) || []).filter((r) => ms(r.first_seen_at) >= since && (!a.vendor || r.vendor === String(a.vendor).toLowerCase()));
    const by = {};
    for (const r of rad) { const v = (by[r.vendor] ||= { vendor: r.vendor, new_models: 0, vendor_first: 0, with_lead: [], priced: 0 }); v.new_models++; if (r.priced) v.priced++; if (r.vendor_lead_hours !== null && r.vendor_lead_hours !== undefined) { v.with_lead.push(r.vendor_lead_hours); if (r.vendor_lead_hours > 0) v.vendor_first++; } }
    const vendors = Object.values(by).map((v) => { const s = [...v.with_lead].sort((x, y) => x - y); return { vendor: v.vendor, new_models: v.new_models, priced: v.priced, vendor_listed_first: v.vendor_first, median_lead_hours: s.length ? s[Math.floor(s.length / 2)] : null, max_lead_hours: s.length ? s[s.length - 1] : null }; })
      .sort((x, y) => y.new_models - x.new_models);
    return out(T, ctx, { status: 'OK', window_days: Number(a.days ?? 45), vendors, models: rad.slice(0, 100).map((r) => ({ id: r.id, vendor: r.vendor, first_seen_at: r.first_seen_at, first_seen_by: r.first_seen_by, vendor_lead_hours: r.vendor_lead_hours, priced: r.priced })) });
  },
  async market_source_disagreements(a, ctx) {
    const T = 'market_source_disagreements';
    let list = (await getDoc(ctx, 'discrepancies')) || [];
    if (Array.isArray(a.models) && a.models.length) { const { docs } = await many(ctx, a.models); const ids = new Set(docs.map((d) => d.id)); list = list.filter((x) => ids.has(x.model)); }
    const rows = list.slice(0, Math.min(500, Number(a.limit ?? 50))).map((x) => {
      const vals = [...(x.authoritative != null ? [['authoritative', x.authoritative]] : []), ...(x.secondary || x.values || [])];
      const nums = vals.map((v) => Number(v[1])).filter(Number.isFinite);
      const lo = Math.min(...nums), hi = Math.max(...nums);
      return { model: x.model, channel: x.channel, price_key: x.key, values: vals.map(([s, v]) => ({ source: s, usd_per_1m: v })), spread_pct: nums.length > 1 && lo > 0 ? Math.round((hi / lo - 1) * 10000) / 100 : null, seen_at: x.at };
    }).sort((p, q) => (q.spread_pct ?? 0) - (p.spread_pct ?? 0));
    return out(T, ctx, { status: 'OK', open: list.length, disagreements: rows, rule: 'A vendor-published value wins for billing; secondary values are shown for planning only.' });
  },
  async market_price_percentile(a, ctx) {
    const T = 'market_price_percentile', d = await one(ctx, a.model);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const idx = await ctx.index(); const self = idx.find((e) => e.id === d.id); const b = blend(self);
    if (b === null) return bad(T, ctx, 'NOT_PRICED');
    const c = d.context_window ? toCount(d.context_window) : null;
    const peers = idx.filter((e) => vendorGrade(e) && blend(e) !== null && (c === null || (e.ctx && toCount(e.ctx) >= c)));
    const sorted = peers.map((e) => ({ id: e.id, b: blend(e) })).sort((x, y) => x.b - y.b);
    const below = sorted.filter((x) => x.b < b).length;
    return out(T, ctx, { status: 'OK', model: d.id, blended_usd_per_1m: b, peers: sorted.length, rank_cheapest_first: below + 1, percentile: sorted.length ? Math.round((below / sorted.length) * 1000) / 10 : null,
      cheaper_peers: sorted.filter((x) => x.b < b).slice(0, 10).map((x) => ({ id: x.id, blended_usd_per_1m: x.b })), basis: 'Blend of 3 input : 1 output tokens on vendor rate cards; peers have at least the same context window.' });
  },

  async cache_schedule_optimizer(a, ctx) {
    const T = 'cache_schedule_optimizer', d = await one(ctx, a.model), P = toCount(a.prefix_tokens);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!P) return bad(T, ctx, 'INVALID_PREFIX_TOKENS');
    const c = ch(d, a.channel); const pc = prefixCosts(d, c, P, ctx.now);
    const times = (Array.isArray(a.request_times_seconds) ? a.request_times_seconds : []).map(Number).filter(Number.isFinite).sort((x, y) => x - y).slice(0, 20000);
    if (!times.length) return bad(T, ctx, 'NO_REQUESTS'); if (pc.input === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const minC = d.min_cacheable_tokens?.value ? toCount(d.min_cacheable_tokens.value) : null;
    const ttls = minC !== null && P < minC ? [] : Object.keys(pc.writes).filter((t) => ttlSec(t) !== null && pc.read !== null);
    const S = ['none', ...ttls];
    const INF = null; let dp = new Map(S.map((s) => [s, INF])); const back = [];
    const step = (prev, s, i) => { // cost of request i ending in state s coming from state prev
      if (s === 'none') return pc.input;
      const alive = prev !== 'none' && prev !== null && i > 0 && times[i] - times[i - 1] <= ttlSec(prev);
      return alive && prev === s ? pc.read : pc.writes[s];
    };
    for (let i = 0; i < times.length; i++) {
      const nd = new Map(), nb = new Map();
      for (const s of S) {
        let best = null, arg = null;
        for (const p of i === 0 ? ['none'] : S) { const base = i === 0 ? 0n : dp.get(p); if (base === null || base === undefined) continue; const v = base + step(p, s, i); if (best === null || v < best) { best = v; arg = p; } }
        nd.set(s, best); nb.set(s, arg);
      }
      dp = nd; back.push(nb);
    }
    let end = S.reduce((x, s) => (dp.get(s) !== null && (x === null || dp.get(s) < dp.get(x)) ? s : x), null);
    const plan = []; let cur = end;
    for (let i = times.length - 1; i >= 0; i--) { const prev = back[i].get(cur); const act = cur === 'none' ? 'NO_CACHE' : i > 0 && prev === cur && times[i] - times[i - 1] <= ttlSec(cur) ? 'READ' : `WRITE_${cur.toUpperCase()}`; plan.push(act); cur = prev; }
    plan.reverse();
    const fixed = (t) => { let tot = 0n, alive = -Infinity; for (const x of times) { if (x <= alive) tot += pc.read; else tot += pc.writes[t]; alive = x + ttlSec(t); } return tot; };
    const runs = []; for (let i = 0; i < plan.length; i++) { if (runs.length && runs[runs.length - 1].action === plan[i]) runs[runs.length - 1].to = i + 1; else runs.push({ action: plan[i], from: i + 1, to: i + 1 }); }
    const optimal = dp.get(end);
    return out(T, ctx, { status: 'OK', model: d.id, channel: c, requests: times.length, prefix_tokens: String(P), cacheable: minC === null ? null : P >= minC, min_cacheable_tokens: minC === null ? null : String(minC),
      optimal_usd: usd(optimal), compare: { no_cache_usd: usd(pc.input * BigInt(times.length)), ...Object.fromEntries(ttls.map((t) => [`always_${t}_usd`, usd(fixed(t))])) },
      saving_vs_no_cache_usd: usd(pc.input * BigInt(times.length) - optimal), plan_runs: runs.slice(0, 500),
      note: 'Prefix tokens only; the rest of each request costs the same under every plan. Reads refresh the TTL, as vendors with "cache hits & refreshes" pricing bill it.' });
  },
  async cache_breakeven_reuses(a, ctx) {
    const T = 'cache_breakeven_reuses', { docs, unresolved } = await many(ctx, a.supported_models), P = toCount(a.prefix_tokens);
    if (!P) return bad(T, ctx, 'INVALID_PREFIX_TOKENS');
    const rows = docs.map((d) => {
      const c = ch(d); const pc = prefixCosts(d, c, P, ctx.now);
      const per = Object.entries(pc.writes).map(([t, w]) => {
        if (pc.read === null || pc.input === null) return { ttl: t, reads_needed: null, reason: 'UNKNOWN_RATE' };
        if (pc.read >= pc.input) return { ttl: t, reads_needed: null, reason: 'READ_NOT_CHEAPER' };
        const extra = w - pc.input; const gain = pc.input - pc.read;
        const n = extra <= 0n ? 0n : (extra + gain - 1n) / gain;
        return { ttl: t, write_usd: usd(w), read_usd: usd(pc.read), uncached_usd: usd(pc.input), reads_needed: Number(n), saving_after_10_reads_usd: usd(pc.input * 11n - (w + pc.read * 10n)) };
      });
      return { model: d.id, channel: c, ttls: per, implicit_cache: !per.length && pc.read !== null ? 'Reads are discounted without a separate write price: caching pays from the first reuse.' : null };
    });
    return out(T, ctx, { status: 'OK', prefix_tokens: String(P), models: rows, unresolved });
  },
  async cache_eligibility_matrix(a, ctx) {
    const T = 'cache_eligibility_matrix', { docs, unresolved } = await many(ctx, a.supported_models), P = toCount(a.prefix_tokens);
    if (!P) return bad(T, ctx, 'INVALID_PREFIX_TOKENS');
    const rows = docs.map((d) => {
      const c = ch(d); const pc = prefixCosts(d, c, P, ctx.now); const minC = d.min_cacheable_tokens?.value ? toCount(d.min_cacheable_tokens.value) : null;
      const storage = (d.channels[c]?.atoms || []).find((x) => x.to == null && x.dim === 'cache_storage_hour');
      return { model: d.id, channel: c, min_cacheable_tokens: minC === null ? null : String(minC), min_source: d.min_cacheable_tokens?.source ?? null, cacheable: minC === null ? (pc.read !== null ? 'UNKNOWN_MINIMUM' : false) : P >= minC,
        ttls_sold: Object.keys(pc.writes), read_discount_pct: pc.read !== null && pc.input ? pct2(pc.input - pc.read, pc.input) : null,
        write_premium_pct: Object.fromEntries(Object.entries(pc.writes).map(([t, w]) => [t, pc.input ? pct2(w - pc.input, pc.input) : null])), storage_usd_per_1m_per_hour: storage?.usd ?? null };
    });
    return out(T, ctx, { status: 'OK', prefix_tokens: String(P), models: rows, unresolved });
  },
  async cache_shared_prefix_chargeback(a, ctx) {
    const T = 'cache_shared_prefix_chargeback', d = await one(ctx, a.model), P = toCount(a.prefix_tokens);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!P) return bad(T, ctx, 'INVALID_PREFIX_TOKENS');
    const c = ch(d, a.channel); const pc = prefixCosts(d, c, P, ctx.now); const ttl = a.cache_ttl || Object.keys(pc.writes)[0];
    const w1 = pc.writes[ttl] ?? null; if (w1 === null || pc.read === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const writes = toCount(a.writes ?? 1) ?? 1n; const cons = (Array.isArray(a.consumers) ? a.consumers : []).slice(0, 200).map((x) => ({ name: String(x?.name ?? '?').slice(0, 80), reads: toCount(x?.reads ?? 0) ?? 0n })).filter((x) => x.reads >= 0n);
    if (!cons.length) return bad(T, ctx, 'NO_CONSUMERS');
    const totalReads = cons.reduce((s, x) => s + x.reads, 0n), writeCost = w1 * writes;
    const rows = cons.map((x) => {
      const own = pc.read * x.reads;
      const prop = totalReads ? (writeCost * x.reads) / totalReads : writeCost / BigInt(cons.length);
      const shap = writeCost / BigInt(cons.length);
      const alone = pc.input * x.reads; // what the team would pay sending the prefix uncached
      return { consumer: x.name, reads: String(x.reads), usage_based_usd: usd(own + prop), shapley_usd: usd(own + shap), uncached_alternative_usd: usd(alone), benefits_from_sharing: own + shap < alone };
    });
    return out(T, ctx, { status: 'OK', model: d.id, channel: c, cache_ttl: ttl, total_cost_usd: usd(writeCost + pc.read * totalReads), write_cost_usd: usd(writeCost), allocations: rows,
      rounding: 'Shares are truncated to 30 decimals; any remainder below 1e-30 USD stays unallocated.' });
  },
  async cache_keepalive_economics(a, ctx) {
    const T = 'cache_keepalive_economics', d = await one(ctx, a.model), P = toCount(a.prefix_tokens);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!P) return bad(T, ctx, 'INVALID_PREFIX_TOKENS');
    const c = ch(d, a.channel); const pc = prefixCosts(d, c, P, ctx.now); const ttl = a.cache_ttl || Object.keys(pc.writes)[0]; const L = ttlSec(ttl);
    if (!L || pc.writes[ttl] === undefined || pc.read === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const pin = toCount(a.ping_input_tokens ?? 1) ?? 1n, pout = toCount(a.ping_output_tokens ?? 1) ?? 1n;
    const ping = cost(d, c, U({ input: pin, cache_read: P, output: pout }), { now: ctx.now }); if (ping === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const times = (Array.isArray(a.request_times_seconds) ? a.request_times_seconds : []).map(Number).filter(Number.isFinite).sort((x, y) => x - y);
    const margin = Math.max(1, Math.floor(L * 0.1));
    let rewrite = 0n, best = 0n; const gaps = [];
    for (let i = 1; i < times.length; i++) {
      const g = times[i] - times[i - 1]; if (g <= L) continue;
      const pings = Math.ceil(g / (L - margin)) - 1;
      const rw = pc.writes[ttl] - pc.read, kp = ping * BigInt(pings);
      rewrite += rw; best += kp < rw ? kp : rw;
      gaps.push({ after_request: i, gap_seconds: g, rewrite_extra_usd: usd(rw), keepalive_pings: pings, keepalive_usd: usd(kp), choose: kp < rw ? 'KEEP_ALIVE' : 'LET_EXPIRE' });
    }
    return out(T, ctx, { status: 'OK', model: d.id, channel: c, cache_ttl: ttl, ping_cost_usd: usd(ping), idle_gaps: gaps.length, rewrite_everywhere_usd: usd(rewrite), best_mix_usd: usd(best), saving_usd: usd(rewrite - best), gaps: gaps.slice(0, 300),
      note: `A keep-alive is a minimal request that reads the cached prefix ${margin}s before expiry.` });
  },

  async tier_cliff_matrix(a, ctx) {
    const T = 'tier_cliff_matrix', { docs, unresolved } = await many(ctx, a.supported_models), O = toCount(a.output_tokens ?? 1000) ?? 1000n;
    const rows = docs.map((d) => { const c = ch(d); const th = thresholds(d, c);
      return { model: d.id, channel: c, context_window: d.context_window ?? null, cliffs: th.map((t) => { const lo = cost(d, c, U({ input: t, output: O }), { now: ctx.now }), hi = cost(d, c, U({ input: t + 1n, output: O }), { now: ctx.now });
        return { threshold_tokens: String(t), cost_at_usd: usd(lo), cost_one_token_over_usd: usd(hi), jump_usd: lo !== null && hi !== null ? usd(hi - lo) : null, jump_pct: lo && hi !== null ? pct2(hi - lo, lo) : null }; }) }; });
    return out(T, ctx, { status: 'OK', output_tokens: String(O), models: rows, unresolved });
  },
  async cost_crossover_points(a, ctx) {
    const T = 'cost_crossover_points', [A, B] = await Promise.all([one(ctx, a.model_a), one(ctx, a.model_b)]);
    if (!A || !B) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const O = toCount(a.output_tokens ?? 1000) ?? 1000n, max = toCount(a.max_tokens ?? '1000000000000') ?? 10n ** 12n;
    const ca = ch(A), cb = ch(B); const lim = (d) => (d.context_window ? toCount(d.context_window) : null);
    const f = (p) => { const x = cost(A, ca, U({ input: p, output: O }), { now: ctx.now }), y = cost(B, cb, U({ input: p, output: O }), { now: ctx.now }); return x === null || y === null ? null : x - y; };
    const grid = new Set(); for (let p = 1n; p <= max; p *= 10n) grid.add(p); grid.add(max);
    for (const t of [...thresholds(A, ca), ...thresholds(B, cb)]) { grid.add(t); grid.add(t + 1n); }
    const pts = [...grid].filter((p) => p >= 1n && p <= max).sort((x, y) => (x < y ? -1 : 1));
    const flips = [];
    for (let i = 1; i < pts.length; i++) {
      const l = f(pts[i - 1]), r = f(pts[i]); if (l === null || r === null || (l < 0n) === (r < 0n) || l === 0n) continue;
      let lo = pts[i - 1], hi = pts[i];
      while (hi - lo > 1n) { const mid = (lo + hi) / 2n; const v = f(mid); if (v !== null && (v < 0n) === (l < 0n)) lo = mid; else hi = mid; }
      flips.push({ from_prompt_tokens: String(hi), cheaper_from_here: r < 0n ? A.id : B.id });
    }
    const first = f(1n);
    return out(T, ctx, { status: 'OK', model_a: A.id, model_b: B.id, output_tokens: String(O), cheaper_at_1_token: first === null ? null : first < 0n ? A.id : first > 0n ? B.id : 'EQUAL', crossovers: flips,
      context_limits: { [A.id]: lim(A) === null ? null : String(lim(A)), [B.id]: lim(B) === null ? null : String(lim(B)) } });
  },
  async context_fill_cost_curve(a, ctx) {
    const T = 'context_fill_cost_curve', { docs, unresolved } = await many(ctx, a.supported_models, 20), O = String(toCount(a.output_tokens ?? 0) ?? 0n), maxT = String(toCount(a.max_tokens ?? '1000000000000') ?? 10n ** 12n);
    const rows = docs.map((d) => { const c = ch(d); const lim = d.context_window ? toCount(d.context_window) : null;
      return { model: d.id, channel: c, context_window: lim === null ? null : String(lim), points: horizonCurve(d, { channel: c, max_tokens: maxT, output_tokens: O, now: ctx.now }).map((p) => {
        const P = BigInt(p.prompt_tokens); if (lim === null || P <= lim) return { ...p, calls: 1 };
        const k = (P + lim - 1n) / lim; const per = cost(d, c, U({ input: (P + k - 1n) / k, output: toCount(O) ?? 0n }), { now: ctx.now });
        return { prompt_tokens: p.prompt_tokens, cost_usd: per === null ? null : usd(per * k), calls: Number(k <= 1000000000000n ? k : 1000000000000n), beyond_context_window: true };
      }) }; });
    return out(T, ctx, { status: 'OK', output_tokens: O, models: rows, unresolved });
  },
  async prompt_trim_value(a, ctx) {
    const T = 'prompt_trim_value', d = await one(ctx, a.model), P = toCount(a.prompt_tokens), O = toCount(a.output_tokens ?? 0) ?? 0n;
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!P) return bad(T, ctx, 'INVALID_TOKENS');
    const c = ch(d); const base = cost(d, c, U({ input: P, output: O }), { now: ctx.now }); if (base === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const items = (Array.isArray(a.removable) ? a.removable : []).slice(0, 40).map((x) => ({ label: String(x?.label ?? '?').slice(0, 80), tokens: toCount(x?.tokens ?? 0) ?? 0n })).filter((x) => x.tokens > 0n && x.tokens <= P);
    const each = items.map((x) => { const v = cost(d, c, U({ input: P - x.tokens, output: O }), { now: ctx.now }); return { label: x.label, tokens: String(x.tokens), saving_usd: v === null ? null : usd(base - v) }; });
    const below = thresholds(d, c).filter((t) => t < P).pop();
    let plan = null;
    if (below !== undefined) {
      const need = P - below; let bestSet = null, bestTok = null;
      if (items.length <= 16) { for (let m = 1; m < 1 << items.length; m++) { let s = 0n; for (let i = 0; i < items.length; i++) if (m & (1 << i)) s += items[i].tokens; if (s >= need && (bestTok === null || s < bestTok)) { bestTok = s; bestSet = m; } } }
      else { const g = [...items].sort((x, y) => (y.tokens > x.tokens ? 1 : -1)); let s = 0n; const pick = []; for (const x of g) { if (s >= need) break; s += x.tokens; pick.push(x); } if (s >= need) { bestTok = s; bestSet = pick; } }
      if (bestTok !== null) { const labels = Array.isArray(bestSet) ? bestSet.map((x) => x.label) : items.filter((_, i) => bestSet & (1 << i)).map((x) => x.label); const v = cost(d, c, U({ input: P - bestTok, output: O }), { now: ctx.now });
        plan = { cut: labels, tokens_removed: String(bestTok), new_prompt_tokens: String(P - bestTok), drops_below_tier: String(below), saving_usd: v === null ? null : usd(base - v) }; }
    }
    return out(T, ctx, { status: 'OK', model: d.id, channel: c, cost_now_usd: usd(base), each_cut: each, tier_plan: plan, tier_boundary_below: below === undefined ? null : String(below) });
  },

  async finance_budget_runway(a, ctx) {
    const T = 'finance_budget_runway', B = parseUsd30(a.budget_usd, false); if (B === null) return bad(T, ctx, 'INVALID_BUDGET');
    let daily = 0n; const lines = [], unresolved = [];
    for (const r of (Array.isArray(a.daily_usage) ? a.daily_usage : []).slice(0, 50)) {
      const d = await one(ctx, r?.model); if (!d) { unresolved.push(r?.model); continue; }
      const c = ch(d, r.channel); const v = cost(d, c, rowUsage(r), { now: ctx.now, batch: !!r.batch }); if (v === null) { unresolved.push(r.model); continue; }
      daily += v; lines.push({ model: d.id, channel: c, daily_usd: usd(v) });
    }
    if (daily === 0n) return bad(T, ctx, 'NOTHING_PRICED', null, { unresolved });
    const g = BigInt(Math.round(Math.max(-99, Number(a.daily_growth_pct ?? 0)) * 10000)); // per-day growth, 1e-6 units
    let left = B, day = 0, today = daily;
    while (left >= today && day < 3650) { left -= today; day++; today = today + (today * g) / 1000000n; if (today <= 0n) break; }
    const start = ms(a.start_date) ?? ctx.now ?? Date.now();
    return out(T, ctx, { status: 'OK', budget_usd: usd(B), daily_cost_today_usd: usd(daily), runway_days: day >= 3650 ? '3650+' : day, exhausted_on: day >= 3650 ? null : iso(start + day * 86400e3).slice(0, 10), daily_growth_pct: Number(a.daily_growth_pct ?? 0), lines, unresolved });
  },
  async finance_commit_breakeven(a, ctx) {
    const T = 'finance_commit_breakeven', d = await one(ctx, a.model); if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER');
    const C = parseUsd30(a.monthly_commit_usd, false), disc = Number(a.discount_pct); if (C === null || !Number.isFinite(disc) || disc < 0 || disc >= 100) return bad(T, ctx, 'INVALID_TERMS');
    const c = ch(d, a.channel); const L = cost(d, c, rowUsage(a.monthly_usage || {}), { now: ctx.now }); if (L === null) return bad(T, ctx, 'UNKNOWN_RATE');
    const f = BigInt(Math.round((100 - disc) * 10000)); const discounted = (L * f) / 1000000n; const pay = discounted > C ? discounted : C;
    const breakEvenList = (C * 1000000n) / f; // list spend at which discounted usage reaches the commitment
    return out(T, ctx, { status: 'OK', model: d.id, channel: c, list_monthly_usd: usd(L), with_commit_usd: usd(pay), saving_usd: usd(L - pay), commitment_used_pct: pct2(discounted, C),
      commit_pays_off_above_list_usd: usd(C), full_discount_above_list_usd: usd(breakEvenList), verdict: pay < L ? 'COMMIT_SAVES' : pay === L ? 'NEUTRAL' : 'COMMIT_COSTS_MORE' });
  },
  async finance_invoice_lines(a, ctx) {
    const T = 'finance_invoice_lines'; const lines = []; let total = 0n; const unresolved = [];
    for (const r of (Array.isArray(a.usage_totals) ? a.usage_totals : []).slice(0, 200)) {
      const d = await one(ctx, r?.model); if (!d) { unresolved.push(r?.model); continue; }
      const c = ch(d, r.channel); const p = priceUsage(d, rowUsage(r), { channel: c, now: ctx.now, batch: !!r.batch });
      if (!p.ok) { unresolved.push(r.model); continue; }
      total += p.expected30;
      for (const l of p.lines) lines.push({ model: d.id, channel: c, dimension: l.dim + (l.ttl ? ` (${l.ttl})` : ''), tier: l.tier ?? null, quantity_tokens: l.tokens, unit_price_usd_per_1m: l.usd_per_1m, amount_usd: l.amount, evidence: (l.evidence || []).map((e) => e.url).filter(Boolean).slice(0, 2) });
    }
    return out(T, ctx, { status: lines.length ? 'OK' : 'NOTHING_PRICED', lines, total_usd: usd(total), unresolved });
  },
  async finance_unit_economics(a, ctx) {
    const T = 'finance_unit_economics', units = Number(a.units); if (!(units > 0)) return bad(T, ctx, 'INVALID_UNITS');
    const byDim = {}; let total = 0n; const unresolved = [];
    for (const r of (Array.isArray(a.usage_totals) ? a.usage_totals : []).slice(0, 200)) {
      const d = await one(ctx, r?.model); if (!d) { unresolved.push(r?.model); continue; }
      const p = priceUsage(d, rowUsage(r), { channel: ch(d, r.channel), now: ctx.now }); if (!p.ok) { unresolved.push(r.model); continue; }
      total += p.expected30; for (const l of p.lines) { const k = l.dim + (l.ttl ? `:${l.ttl}` : ''); byDim[k] = (byDim[k] || 0n) + (parseUsd30(l.amount) ?? 0n); }
    }
    const U6 = BigInt(Math.round(units * 1e6)); const per = (x) => (x * 1000000n) / U6; const shock = Number(a.shock_pct ?? 10);
    return out(T, ctx, { status: total ? 'OK' : 'NOTHING_PRICED', total_usd: usd(total), unit_name: a.unit_name || 'unit', units, cost_per_unit_usd: usd(per(total)),
      dimensions: Object.entries(byDim).map(([k, v]) => ({ dimension: k, usd: usd(v), share_pct: pct2(v, total), per_unit_if_price_moves_usd: usd(per(total + (v * BigInt(Math.round(shock * 100))) / 10000n)) })).sort((x, y) => y.share_pct - x.share_pct),
      shock_pct: shock, unresolved });
  },
  async finance_showback(a, ctx) {
    const T = 'finance_showback', keys = (Array.isArray(a.group_by) && a.group_by.length ? a.group_by : ['team']).slice(0, 4).map(String);
    const groups = new Map(); const docs = new Map(); let total = 0n, skipped = 0;
    for (const r of (Array.isArray(a.records) ? a.records : []).slice(0, 20000)) {
      const q = String(r?.model ?? ''); if (!docs.has(q)) docs.set(q, await one(ctx, q)); const d = docs.get(q); if (!d) { skipped++; continue; }
      const v = cost(d, ch(d, r.channel), rowUsage(r), { now: ctx.now }); if (v === null) { skipped++; continue; }
      const g = keys.map((k) => String(r[k] ?? '(none)')).join(' \u203a '); const e = groups.get(g) || { total: 0n, models: {} };
      e.total += v; e.models[d.id] = (e.models[d.id] || 0n) + v; groups.set(g, e); total += v;
    }
    const rows = [...groups.entries()].sort((x, y) => (y[1].total > x[1].total ? 1 : -1)).map(([g, e]) => ({ group: g, usd: usd(e.total), share_pct: pct2(e.total, total),
      models: Object.entries(e.models).sort((x, y) => (y[1] > x[1] ? 1 : -1)).slice(0, 5).map(([m, v]) => ({ model: m, usd: usd(v) })) }));
    return out(T, ctx, { status: rows.length ? 'OK' : 'NOTHING_PRICED', group_by: keys, total_usd: usd(total), groups: rows.slice(0, 500), rows_skipped: skipped });
  },
  async finance_reasoning_budget(a, ctx) {
    const T = 'finance_reasoning_budget', { docs, unresolved } = await many(ctx, a.supported_models), P = toCount(a.prompt_tokens ?? 2000) ?? 2000n, V = toCount(a.visible_output_tokens ?? 800) ?? 800n;
    const efforts = (Array.isArray(a.efforts) ? a.efforts : []).slice(0, 10).map((e) => ({ name: String(e?.name ?? '?'), r: toCount(e?.reasoning_tokens ?? 0) ?? 0n }));
    const rows = docs.map((d) => { const c = ch(d); const mo = d.max_output ? toCount(d.max_output) : null;
      return { model: d.id, channel: c, max_output: mo === null ? null : String(mo), efforts: efforts.map((e) => { const v = cost(d, c, U({ input: P, output: V + e.r }), { now: ctx.now });
        return { effort: e.name, reasoning_tokens: String(e.r), max_tokens_needed: String(V + e.r), cost_usd: usd(v), fits_output_limit: mo === null ? null : V + e.r <= mo }; }) }; });
    return out(T, ctx, { status: 'OK', prompt_tokens: String(P), visible_output_tokens: String(V), models: rows, unresolved, note: 'Reasoning tokens are billed as output tokens on the vendor rate card.' });
  },

  async bill_identify_model_from_charge(a, ctx) {
    const T = 'bill_identify_model_from_charge', idx = await ctx.index();
    const fp = fingerprintBill(idx, a.usage ?? {}, a.actual_billed_usd, { relative_tolerance: a.relative_tolerance ?? '0.005', limit: Math.min(50, Number(a.limit ?? 10)) });
    return out(T, ctx, { status: fp.status === 'OK' ? (fp.matches.length ? 'MATCHED' : 'NO_MATCH') : fp.status, matches: fp.matches, compared_rate_cards: fp.compared ?? 0,
      scope: 'Billing arithmetic on published headline rates; tiered models are flagged and should be confirmed with reconcile_usage_receipt.' });
  },
  async bill_usage_counter_lint(a, ctx) {
    const T = 'bill_usage_counter_lint'; const rows = [];
    for (const [i, r0] of (Array.isArray(a.records) ? a.records : []).slice(0, 5000).entries()) {
      const r = r0?.usage ?? r0 ?? {}; const issues = [];
      const num = (k) => (r[k] === undefined ? undefined : r[k]);
      for (const [k, v] of Object.entries(r)) if (/tokens?$|Count$/.test(k) && v !== null && typeof v !== 'object' && !(Number.isSafeInteger(Number(v)) && Number(v) >= 0 && String(v).match(/^\d+$/))) issues.push(`NOT_A_NON_NEGATIVE_INTEGER:${k}`);
      const pt = Number(num('prompt_tokens')), ct = Number(num('completion_tokens')), cached = Number(r.prompt_tokens_details?.cached_tokens ?? r.cached_tokens), rsn = Number(r.completion_tokens_details?.reasoning_tokens ?? r.reasoning_tokens), tt = Number(num('total_tokens'));
      if (Number.isFinite(cached) && Number.isFinite(pt) && cached > pt) issues.push('CACHED_ABOVE_PROMPT');
      if (Number.isFinite(rsn) && Number.isFinite(ct) && rsn > ct) issues.push('REASONING_ABOVE_COMPLETION');
      if (Number.isFinite(tt) && Number.isFinite(pt) && Number.isFinite(ct) && tt !== pt + ct) issues.push('TOTAL_NOT_PROMPT_PLUS_COMPLETION');
      if (r.prompt_tokens !== undefined && r.cache_read_input_tokens !== undefined) issues.push('MIXED_OPENAI_AND_ANTHROPIC_COUNTERS');
      if (r.input_tokens !== undefined && r.cache_read_input_tokens !== undefined && /openai|gpt|o\d/.test(String(r0?.model || ''))) issues.push('ANTHROPIC_CONVENTION_ON_OPENAI_MODEL');
      const pc = Number(r.promptTokenCount ?? r.usageMetadata?.promptTokenCount), cc = Number(r.cachedContentTokenCount ?? r.usageMetadata?.cachedContentTokenCount);
      if (Number.isFinite(pc) && Number.isFinite(cc) && cc > pc) issues.push('GEMINI_CACHED_ABOVE_PROMPT');
      const w = r.cache_creation; if (w && r.cache_creation_input_tokens !== undefined && Number(w.ephemeral_5m_input_tokens ?? 0) + Number(w.ephemeral_1h_input_tokens ?? 0) > Number(r.cache_creation_input_tokens)) issues.push('TTL_SPLIT_ABOVE_TOTAL_WRITES');
      const n = normalizeUsage(r); if (!n.ok && !issues.length) issues.push('UNRECOGNISED_SHAPE');
      for (const x of n.notes || []) issues.push(x);
      if (issues.length) rows.push({ row: i + 1, model: r0?.model ?? null, issues: [...new Set(issues)] });
    }
    return out(T, ctx, { status: rows.length ? 'ISSUES_FOUND' : 'CLEAN', checked: Math.min(5000, (a.records || []).length), rows_with_issues: rows.length, issues: rows.slice(0, 500) });
  },
  async bill_convert_usage_convention(a, ctx) {
    const T = 'bill_convert_usage_convention', n = normalizeUsage(a.usage ?? {});
    if (!n.ok) return bad(T, ctx, 'INVALID_USAGE', 'Pass the usage object exactly as the provider returned it.');
    const w = n.cache_write + n.cache_write_5m + n.cache_write_1h, prompt = n.input + n.cache_read + w, S = (x) => String(x);
    return out(T, ctx, { status: 'OK', detected_convention: n.convention, buckets: { uncached_input: S(n.input), cache_read: S(n.cache_read), cache_write_5m: S(n.cache_write_5m), cache_write_1h: S(n.cache_write_1h), cache_write_unspecified: S(n.cache_write), output_including_reasoning: S(n.output), reasoning: S(n.reasoning_tokens ?? 0n) },
      as_openai: { prompt_tokens: S(prompt), prompt_tokens_details: { cached_tokens: S(n.cache_read) }, completion_tokens: S(n.output), completion_tokens_details: { reasoning_tokens: S(n.reasoning_tokens ?? 0n) }, total_tokens: S(prompt + n.output) },
      as_anthropic: { input_tokens: S(n.input), cache_read_input_tokens: S(n.cache_read), cache_creation_input_tokens: S(w), cache_creation: { ephemeral_5m_input_tokens: S(n.cache_write_5m + n.cache_write), ephemeral_1h_input_tokens: S(n.cache_write_1h) }, output_tokens: S(n.output) },
      as_gemini: { promptTokenCount: S(prompt), cachedContentTokenCount: S(n.cache_read), candidatesTokenCount: S(n.output - (n.reasoning_tokens ?? 0n)), thoughtsTokenCount: S(n.reasoning_tokens ?? 0n), totalTokenCount: S(prompt + n.output) },
      notes: n.notes });
  },
  async bill_reverse_tokens(a, ctx) {
    const T = 'bill_reverse_tokens', d = await one(ctx, a.model), B = parseUsd30(a.actual_billed_usd, false);
    if (!d) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (B === null) return bad(T, ctx, 'INVALID_BILLED_AMOUNT');
    const field = a.unknown, known = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, ...(a.known || {}) }; delete known[field];
    if (!['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'].includes(field)) return bad(T, ctx, 'INVALID_UNKNOWN');
    const c = ch(d, a.channel); const f = (n) => cost(d, c, rowUsage({ ...known, [field]: String(n) }), { now: ctx.now });
    const f0 = f(0n); if (f0 === null) return bad(T, ctx, 'UNKNOWN_RATE');
    if (B < f0) return out(T, ctx, { status: 'BILLED_BELOW_KNOWN_COUNTERS', known_counters_cost_usd: usd(f0) });
    let lo = 0n, hi = 1n; while ((f(hi) ?? B + 1n) <= B && hi < 10n ** 15n) hi *= 2n;
    while (hi - lo > 1n) { const m = (lo + hi) / 2n; const v = f(m); if (v !== null && v <= B) lo = m; else hi = m; }
    const at = f(lo);
    return out(T, ctx, { status: at === B ? 'EXACT' : 'NEAREST', model: d.id, channel: c, unknown: field, solved_tokens: String(lo), cost_at_solution_usd: usd(at), residual_usd: usd(B - at),
      next_token_cost_usd: usd(f(lo + 1n)), note: 'Prices are monotonic in tokens, so the solution is the largest count whose cost does not exceed the charge.' });
  },

  async route_pareto_frontier(a, ctx) {
    const T = 'route_pareto_frontier', { docs, unresolved } = await many(ctx, a.supported_models), wl = workloadOf(a);
    if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    const scores = new Map(); for (const [k, v] of Object.entries(a.quality_scores || {})) { const d = await one(ctx, k); if (d && Number.isFinite(Number(v))) scores.set(d.id, Number(v)); }
    const pts = docs.map((d) => { const c = channelsOf(d, ['vendor'])[0] || ch(d); const rc = c ? runCost(d, c, wl, {}, ctx.now) : { ok: false }; const s = scoreOf(d, scores);
      return { model: d.id, channel: c, cost: rc.ok ? rc.total : null, score: s.score, basis: s.basis }; }).filter((p) => p.cost !== null && p.score !== null);
    const bases = new Set(pts.map((p) => p.basis));
    const pool = bases.size > 1 ? pts.filter((p) => p.basis === 'CUSTOMER_EVAL') : pts;
    const front = pool.filter((p) => !pool.some((q) => q !== p && q.cost <= p.cost && q.score >= p.score && (q.cost < p.cost || q.score > p.score))).sort((x, y) => (x.cost < y.cost ? -1 : 1));
    return out(T, ctx, { status: front.length ? 'OK' : 'NO_SCORED_MODELS', workload: { prompt_tokens: String(wl.P), output_tokens: String(wl.O), requests: String(wl.N) },
      frontier: front.map((p) => ({ model: p.model, channel: p.channel, total_usd: usd(p.cost), quality_score: p.score, basis: p.basis })),
      dominated: pool.filter((p) => !front.includes(p)).map((p) => p.model), unscored: docs.filter((d) => !pts.some((p) => p.model === d.id)).map((d) => d.id), unresolved });
  },
  async route_vendor_concentration(a, ctx) {
    const T = 'route_vendor_concentration'; const byV = {}, byC = {}; let total = 0n; const models = [], unresolved = [];
    for (const r of (Array.isArray(a.usage_mix) ? a.usage_mix : []).slice(0, 50)) {
      const d = await one(ctx, r?.model); if (!d) { unresolved.push(r?.model); continue; }
      const c = ch(d, r.channel); const v = cost(d, c, rowUsage(r), { now: ctx.now }); if (v === null) { unresolved.push(r.model); continue; }
      total += v; byV[d.vendor] = (byV[d.vendor] || 0n) + v; byC[c] = (byC[c] || 0n) + v;
      const alt = Object.keys(d.channels || {}).filter((x) => x !== c && (d.channels[x].atoms || []).some((y) => y.to == null && y.dim === 'input'));
      models.push({ model: d.id, channel: c, usd: usd(v), same_weights_failover_channels: alt });
    }
    const share = (o) => Object.entries(o).map(([k, v]) => ({ key: k, usd: usd(v), share_pct: pct2(v, total) })).sort((x, y) => y.share_pct - x.share_pct);
    const vs = share(byV); const hhi = Math.round(vs.reduce((s, x) => s + (x.share_pct ?? 0) ** 2, 0));
    return out(T, ctx, { status: total ? 'OK' : 'NOTHING_PRICED', total_usd: usd(total), by_vendor: vs, by_channel: share(byC), hhi, concentration: hhi > 2500 ? 'HIGH' : hhi > 1500 ? 'MODERATE' : 'LOW',
      models_without_failover: models.filter((m) => !m.same_weights_failover_channels.length).map((m) => m.model), models, unresolved });
  },
};

async function merkleFor(ctx, d) {
  const leaves = await sharded(ctx, 'leaves'); const manifest = await getDoc(ctx, 'pack:latest');
  if (!leaves?.length || !manifest?.root) return { status: 'LEDGER_PACK_UNAVAILABLE' };
  const i = leaves.findIndex((x) => x[0] === d.id); if (i < 0) return { status: 'NOT_IN_SIGNED_PACK', model: d.id };
  const leaf = await leafHash(d);
  const hashes = leaves.map((x) => x[1]); const proof = await merkleProof(hashes, i);
  const valid = leaf === hashes[i] && (await verifyProof(leaf, proof, manifest.root));
  return { status: valid ? 'VERIFIED' : 'MISMATCH', model: d.id, epoch: manifest.epoch, leaf_index: i, leaves: hashes.length, leaf_hash: leaf, published_leaf_hash: hashes[i], proof, root: manifest.root,
    proof_valid: valid, signature: manifest.signature ? { alg: manifest.alg, key_id: manifest.key_id ?? null } : null, signature_valid: manifest.signature ? await verifyManifest(manifest) : null,
    leaf_algorithm: manifest.leaf_algorithm ?? 'sha256("leaf:" + canonical_json(model_doc))', node_algorithm: manifest.node_algorithm ?? 'sha256("node:" + left + right)' };
}
