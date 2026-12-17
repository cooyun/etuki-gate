// Etuki ledger pricing kernel. One implementation shared by the website, hosted MCP, REST API,
// the stdio MCP package and the collectors. Pure ESM, deterministic, no I/O.
//
// A model document carries price atoms per channel. Each atom prices one dimension (input, output,
// cache_read, cache_write, cache_storage_hour, reasoning, ...) inside a tier (gt < basis <= lte, open
// ended when null) for one modifier set (batch, inference geo, cache TTL, service tier), effective
// in [from, to). Unknown is never zero: a missing rate makes the result UNKNOWN, a possible but
// unproven long-context tier makes it TIER_UNVERIFIED, and neither can produce ABOVE_RATE_CARD.
import { parseRate, parseMult, toCount, usd30, parseUsd30, roundUsd, ratio, absBig, ONE_MULT, AMOUNT_SCALE } from './decimal.mjs';

const TEN = 10n;
export const DEFAULT_TOLERANCE_USD = '0.000001';
export const STALE_HOURS_DEFAULT = 48;

// ---------- usage normalisation (every provider's receipt shape) ----------
const num = (v) => toCount(v);
const pick = (o, ...paths) => {
  for (const p of paths) {
    let cur = o;
    for (const k of p.split('.')) cur = cur == null ? undefined : cur[k];
    if (cur !== undefined && cur !== null && cur !== '') return cur;
  }
  return undefined;
};

/**
 * Normalise a usage object from OpenAI, Anthropic, Gemini, Bedrock, Azure, OpenRouter, LiteLLM or a CSV row.
 * Output counts are exclusive buckets (BigInt). Unknown or negative values make `ok` false.
 */
export function normalizeUsage(raw = {}) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const notes = [];
  const g = (...p) => pick(u, ...p);
  let convention = 'exclusive';
  let input, cacheRead, w5, w1h, wUnspec, output, reasoning = 0n, reasoningSeparate = false;

  const anthropic = g('input_tokens') !== undefined && (g('cache_read_input_tokens') !== undefined || g('cache_creation_input_tokens') !== undefined || g('cache_creation') !== undefined);
  const gemini = g('promptTokenCount', 'usageMetadata.promptTokenCount') !== undefined;
  const openai = g('prompt_tokens') !== undefined;

  if (gemini) {
    const p = num(g('promptTokenCount', 'usageMetadata.promptTokenCount'));
    cacheRead = num(g('cachedContentTokenCount', 'usageMetadata.cachedContentTokenCount'));
    input = p === null || cacheRead === null ? null : p - cacheRead;
    output = num(g('candidatesTokenCount', 'usageMetadata.candidatesTokenCount'));
    reasoning = num(g('thoughtsTokenCount', 'usageMetadata.thoughtsTokenCount')) ?? 0n;
    reasoningSeparate = true; // Gemini reports thinking outside candidates
    w5 = 0n; w1h = 0n; wUnspec = 0n; convention = 'gemini-inclusive';
  } else if (anthropic || (!openai && g('input_tokens') !== undefined)) {
    input = num(g('input_tokens', 'inputTokens', 'uncached_input_tokens'));
    cacheRead = num(g('cache_read_input_tokens', 'cache_read_tokens', 'cacheReadInputTokens'));
    w5 = num(g('cache_creation.ephemeral_5m_input_tokens', 'cache_write_5m_tokens'));
    w1h = num(g('cache_creation.ephemeral_1h_input_tokens', 'cache_write_1h_tokens'));
    const total = num(g('cache_creation_input_tokens', 'cache_write_tokens', 'cacheWriteInputTokens'));
    const split = (w5 ?? 0n) + (w1h ?? 0n);
    wUnspec = total === null ? null : total > split ? total - split : 0n;
    output = num(g('output_tokens', 'outputTokens', 'completion_tokens'));
  } else if (openai) {
    const p = num(g('prompt_tokens'));
    cacheRead = num(g('prompt_tokens_details.cached_tokens', 'cached_tokens', 'input_tokens_details.cached_tokens')) ?? 0n;
    input = p === null || cacheRead === null ? null : p - cacheRead;
    if (input !== null && input < 0n) { notes.push('CACHED_EXCEEDS_PROMPT'); input = null; }
    w5 = 0n; w1h = 0n; wUnspec = num(g('cache_write_tokens', 'cache_creation_input_tokens')) ?? 0n;
    if (wUnspec > 0n && input !== null) { input = input >= wUnspec ? input - wUnspec : null; }
    output = num(g('completion_tokens', 'output_tokens'));
    reasoning = num(g('completion_tokens_details.reasoning_tokens', 'reasoning_tokens')) ?? 0n; // already inside completion_tokens
    convention = 'openai-inclusive';
  } else {
    input = num(g('input', 'prompt', 'tokens_in')) ?? 0n; cacheRead = num(g('cache_read')) ?? 0n;
    w5 = num(g('cache_write_5m')) ?? 0n; w1h = num(g('cache_write_1h')) ?? 0n; wUnspec = num(g('cache_write')) ?? 0n;
    output = num(g('output', 'completion', 'tokens_out')) ?? 0n;
  }
  const storage = num(g('cache_storage_token_hours', 'storage_token_hours')) ?? 0n;
  const fields = { input, cache_read: cacheRead ?? 0n, cache_write_5m: w5 ?? 0n, cache_write_1h: w1h ?? 0n, cache_write: wUnspec ?? 0n,
    output: output === null ? null : output + (reasoningSeparate ? reasoning : 0n), storage_token_hours: storage };
  const ok = Object.values(fields).every((v) => v !== null && v !== undefined);
  return { ok, convention, reasoning_tokens: reasoning, reasoning_separate: reasoningSeparate, notes, ...fields };
}

export const promptTotal = (u) => (u.input ?? 0n) + u.cache_read + u.cache_write_5m + u.cache_write_1h + u.cache_write;

// ---------- atom selection ----------
const isoMs = (t) => { const v = typeof t === 'number' ? t : Date.parse(t); return Number.isFinite(v) ? v : null; };
const activeAt = (a, atMs) => (isoMs(a.from) ?? 0) <= atMs && (a.to == null || atMs < isoMs(a.to));
const inTier = (a, basis) => {
  const t = a.tier || {};
  const gt = t.gt == null ? null : toCount(t.gt), lte = t.lte == null ? null : toCount(t.lte);
  return (gt === null || basis > gt) && (lte === null || basis <= lte);
};
const hasTier = (a) => a.tier && (a.tier.gt != null || a.tier.lte != null);
const modOf = (a) => ({ batch: !!a.mod?.batch, geo: a.mod?.geo || 'global', ttl: a.mod?.ttl ?? null, svc: a.mod?.svc || 'standard' });

/** Pick the channel: explicit, else the vendor's own channel, else the best-verified channel. */
export function selectChannel(doc, channel) {
  const chans = doc?.channels || {};
  if (channel && chans[channel]) return channel;
  if (channel && channel !== 'auto') {
    const hit = Object.keys(chans).find((c) => c === channel || c.endsWith(':' + channel) || c.replace(/^[a-z]+:/, '') === channel);
    if (hit) return hit;
    return null;
  }
  const vendorCh = `vendor:${doc?.vendor}`;
  if (chans[vendorCh]) return vendorCh;
  const rank = { VERIFIED: 0, AUTHORITATIVE_SINGLE: 1, CORROBORATED_SECONDARY: 2, SECONDARY_SINGLE: 3, NEEDS_REVIEW: 8, CONFLICT: 9 };
  // Free variants ($0, rate-limited) are never picked automatically for a paid workload; ask for them by name.
  const free = (c) => (/-free$/.test(c) ? 1 : 0);
  return Object.keys(chans).sort((a, b) => free(a) - free(b) || (rank[chans[a].status] ?? 5) - (rank[chans[b].status] ?? 5) || a.localeCompare(b))[0] || null;
}

function candidates(atoms, dim, want, atMs) {
  // A promotional rate with a published end date stops pricing after it (the post-promo rate is then unknown, never the promo).
  // A rate announced for a later date (starts_at, e.g. the post-promotion rate) applies only from that date.
  return atoms.filter((a) => a.dim === dim && activeAt(a, atMs) && !(a.valid_until && atMs >= isoMs(a.valid_until)) && !(a.starts_at && atMs < isoMs(a.starts_at)) && !['CONFLICT', 'REJECTED', 'NEEDS_REVIEW'].includes(a.status)).filter((a) => {
    const m = modOf(a);
    return m.batch === want.batch && m.svc === want.svc && (want.ttl === undefined || m.ttl === want.ttl);
  });
}

function rateFor(ch, dim, want, basis, atMs) {
  const atoms = ch.atoms || [];
  let histNote = null;
  if (want.fallback && !candidates(atoms, dim, want, atMs).length) {
    // The request predates the ledger's history for this dimension: use the earliest recorded price, flagged.
    const firsts = atoms.filter((a) => a.dim === dim).map((a) => isoMs(a.from)).filter((t) => t !== null && t > atMs);
    if (firsts.length) { atMs = Math.min(...firsts); histNote = 'PRICE_BEFORE_LEDGER_HISTORY'; }
  }
  let list = candidates(atoms, dim, want, atMs).filter((a) => (a.mod?.geo || 'global') === want.geo);
  let mult = ONE_MULT, geoNote = null, batchNote = null;
  if (!list.length && want.geo !== 'global') {
    const gm = atoms.find((a) => a.dim === 'geo_multiplier' && (a.mod?.geo) === want.geo && activeAt(a, atMs));
    if (gm) { list = candidates(atoms, dim, want, atMs).filter((a) => (a.mod?.geo || 'global') === 'global'); mult = parseMult(gm.mult ?? gm.usd); geoNote = `GEO_MULTIPLIER_${want.geo.toUpperCase()}`; }
    else return { status: 'GEO_UNKNOWN' };
  }
  if (!list.length && want.batch) {
    const bm = atoms.find((a) => a.dim === 'batch_multiplier' && activeAt(a, atMs));
    if (bm) {
      list = candidates(atoms, dim, { ...want, batch: false }, atMs).filter((a) => (a.mod?.geo || 'global') === 'global');
      mult = (mult * parseMult(bm.mult ?? bm.usd)) / ONE_MULT; batchNote = 'BATCH_MULTIPLIER';
    }
  }
  if (!list.length) return { status: 'MISSING' };
  const tiered = list.filter(hasTier);
  const hit = tiered.length ? tiered.find((a) => inTier(a, basis)) || list.find((a) => !hasTier(a)) : list[0];
  if (!hit) return { status: 'TIER_GAP' };
  const rate = parseRate(hit.usd);
  if (rate === null) return { status: 'MISSING' };
  const promoNote = hit.valid_until ? `PROMO_RATE_UNTIL_${String(hit.valid_until).slice(0, 10)}` : null;
  return { status: 'OK', atom: hit, rate, mult, notes: [geoNote, batchNote, histNote, promoNote, hit.derived || null].filter(Boolean) };
}

/** True when the timestamp falls in the vendor's peak windows (UTC, listed weekdays). */
export function inPeakHours(s, ms) {
  const d = new Date(ms), day = d.getUTCDay(), mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (Array.isArray(s?.days) && !s.days.includes(day)) return false;
  const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
  return (s?.windows || []).some(([a, b]) => mins >= toMin(a) && mins < toMin(b));
}

function smallestTierThreshold(doc, ch) {
  const ev = [...(doc.tier_evidence || []), ...((ch.atoms || []).filter(hasTier).map((a) => ({ threshold: a.tier.gt ?? a.tier.lte })))];
  const vals = ev.map((e) => toCount(e.threshold)).filter((v) => v !== null && v > 0n);
  return vals.length ? vals.reduce((m, v) => (v < m ? v : m)) : null;
}

function newestEvidence(ch) {
  let best = null;
  for (const a of ch.atoms || []) for (const e of a.ev || []) { const t = isoMs(e.at); if (t !== null && (best === null || t > best)) best = t; }
  return best;
}

/**
 * Price a normalised usage on one channel. Returns exact lines and an `issues` list.
 * opts: { channel, at, geo, batch, svc, now, stale_hours, default_ttl }
 */
export function priceUsage(doc, usageRaw, opts = {}) {
  const u = usageRaw && usageRaw.ok !== undefined && typeof usageRaw.cache_read === 'bigint' ? usageRaw : normalizeUsage(usageRaw);
  const channel = selectChannel(doc, opts.channel);
  const issues = [...(u.notes || [])];
  if (!doc) return { ok: false, channel: null, lines: [], expected30: null, issues: ['MODEL_NOT_IN_LEDGER'] };
  if (!u.ok) return { ok: false, channel, lines: [], expected30: null, issues: [...issues, 'INVALID_USAGE'] };
  if (!channel) return { ok: false, channel: null, lines: [], expected30: null, issues: [...issues, 'CHANNEL_NOT_IN_LEDGER'] };
  const ch = doc.channels[channel];
  const atMs = opts.at ? isoMs(opts.at) : (opts.now ?? Date.now());
  if (atMs === null) return { ok: false, channel, lines: [], expected30: null, issues: [...issues, 'INVALID_AT'] };
  const want = { batch: !!opts.batch, geo: opts.geo || 'global', svc: opts.svc || 'standard', fallback: !!opts.at_fallback };
  // Peak / off-peak pricing (vendor schedule on the channel): with a request timestamp the off-peak rate applies outside
  // peak hours; without one (planning) the peak rate is used and reported as an assumption.
  let timeOfDay = null;
  if (!opts.svc && !opts.batch && ch.peak_schedule && (ch.atoms || []).some((a) => a.to == null && a.mod?.svc === 'off_peak')) {
    if (opts.at) {
      const peak = inPeakHours(ch.peak_schedule, atMs);
      if (!peak) want.svc = 'off_peak';
      timeOfDay = { applied: peak ? 'peak' : 'off_peak', schedule: ch.peak_schedule,
        ...(ch.peak_schedule.holidays_excluded ? { note: 'Public holidays are off-peak at the vendor; holidays are not modelled here.' } : {}) };
    } else timeOfDay = { applied: 'peak', assumed: true, schedule: ch.peak_schedule };
  }
  const basis = promptTotal(u);
  const lines = [];
  let total = 0n, unknown = false, tierUnverified = false;
  const writeTtls = new Set((ch.atoms || []).filter((a) => a.dim === 'cache_write').map((a) => a.mod?.ttl ?? null));
  const defaultTtl = opts.default_ttl ?? (writeTtls.has('5m') ? '5m' : writeTtls.has(null) ? null : [...writeTtls][0] ?? null);
  const plan = [
    ['input', u.input, { ...want }], ['cache_read', u.cache_read, { ...want }], ['output', u.output, { ...want }],
    ['cache_write', u.cache_write_5m, { ...want, ttl: '5m' }], ['cache_write', u.cache_write_1h, { ...want, ttl: '1h' }],
    ['cache_write', u.cache_write, { ...want, ttl: defaultTtl }], ['cache_storage_hour', u.storage_token_hours, { ...want }],
  ];
  if (u.cache_write > 0n && writeTtls.size > 1 && opts.default_ttl === undefined) issues.push(`ASSUMED_CACHE_TTL_${String(defaultTtl).toUpperCase()}`);
  for (const [dim, tokens, w] of plan) {
    if (!tokens) continue;
    let r = rateFor(ch, dim, w, basis, atMs);
    let priceDim = dim;
    if (r.status === 'MISSING' && dim === 'cache_write' && ch.write_premium === false) { r = rateFor(ch, 'input', { ...want }, basis, atMs); priceDim = 'input'; if (r.status === 'OK') r.notes = [...r.notes, 'WRITE_BILLED_AS_INPUT']; }
    if (r.status !== 'OK') {
      unknown = true; issues.push(`${r.status}:${dim}${w.ttl ? ':' + w.ttl : ''}`);
      lines.push({ dim, ttl: w.ttl ?? null, tokens: tokens.toString(), usd_per_1m: null, amount: null, status: r.status });
      continue;
    }
    const amount = tokens * r.rate * r.mult;
    total += amount;
    if (!hasTier(r.atom)) {
      const t = smallestTierThreshold(doc, ch);
      if (t !== null && basis > t && ['input', 'output', 'cache_read', 'cache_write'].includes(dim)) { tierUnverified = true; }
    }
    lines.push({ dim, priced_as: priceDim !== dim ? priceDim : undefined, ttl: w.ttl ?? null, tokens: tokens.toString(), usd_per_1m: r.atom.usd,
      multiplier: r.mult === ONE_MULT ? undefined : ratio(r.mult, ONE_MULT, 6), tier: hasTier(r.atom) ? r.atom.tier : null,
      amount: usd30(amount), status: r.atom.status, evidence: (r.atom.ev || []).slice(0, 4), notes: r.notes.length ? r.notes : undefined });
  }
  if (tierUnverified) issues.push('TIER_UNVERIFIED');
  const newest = newestEvidence(ch);
  const staleH = opts.stale_hours ?? STALE_HOURS_DEFAULT;
  const stale = !opts.at && (newest === null || (opts.now ?? Date.now()) - newest > staleH * 3600e3);
  if (stale) issues.push('STALE_EVIDENCE');
  return { ok: !unknown, channel, channel_status: ch.status, lines, expected30: unknown ? null : total, known_subtotal30: total,
    basis_prompt_tokens: basis.toString(), tier_unverified: tierUnverified, stale, evidence_newest_at: newest ? new Date(newest).toISOString() : null, issues,
    ...(timeOfDay ? { time_of_day: timeOfDay } : {}) };
}

// ---------- reconciliation ----------
export function verdictOf(priced, billed30, tol30) {
  if (!priced.ok) return priced.issues.includes('MODEL_NOT_IN_LEDGER') ? 'UNKNOWN_MODEL' : 'UNKNOWN_RATE';
  if (priced.tier_unverified) return 'TIER_UNVERIFIED';
  if (billed30 === null || billed30 === undefined) return priced.stale ? 'INDICATIVE_STALE' : 'PRICED';
  const d = billed30 - priced.expected30;
  if (absBig(d) <= tol30) return 'MATCH';
  if (priced.stale) return 'INDICATIVE_STALE';
  return d > 0n ? 'ABOVE_RATE_CARD' : 'BELOW_RATE_CARD';
}

/** Alternative billing interpretations used to explain a variance. Each returns {usage, opts} or null. */
function hypotheses(doc, u, opts) {
  const ch = doc.channels[selectChannel(doc, opts.channel)] || { atoms: [] };
  const atoms = ch.atoms || [];
  const has = (f) => atoms.some(f);
  const H = [];
  const writes = u.cache_write + u.cache_write_5m + u.cache_write_1h;
  const ttls = [...new Set(atoms.filter((a) => a.dim === 'cache_write' && a.to == null).map((a) => a.mod?.ttl ?? null))];
  if (writes > 0n && ttls.length > 1)
    for (const ttl of ttls) H.push({ id: `CACHE_TTL_BILLED_AS_${String(ttl).toUpperCase()}`,
      apply: (x, o) => ({ usage: { ...x, cache_write: x.cache_write + x.cache_write_5m + x.cache_write_1h, cache_write_5m: 0n, cache_write_1h: 0n }, opts: { ...o, default_ttl: ttl } }) });
  for (const g of new Set(atoms.filter((a) => a.dim === 'geo_multiplier' || (a.mod?.geo && a.mod.geo !== 'global')).map((a) => a.mod?.geo)))
    if (g && g !== (opts.geo || 'global')) H.push({ id: `INFERENCE_GEO_${g.toUpperCase()}`, apply: (x, o) => ({ usage: x, opts: { ...o, geo: g } }) });
  if (has((a) => a.mod?.batch) || has((a) => a.dim === 'batch_multiplier'))
    H.push({ id: opts.batch ? 'BILLED_AS_STANDARD_NOT_BATCH' : 'BILLED_AS_BATCH', apply: (x, o) => ({ usage: x, opts: { ...o, batch: !o.batch } }) });
  for (const s of new Set(atoms.map((a) => a.mod?.svc).filter((s) => s && s !== (opts.svc || 'standard'))))
    H.push({ id: `SERVICE_TIER_${s.toUpperCase()}`, apply: (x, o) => ({ usage: x, opts: { ...o, svc: s } }) });
  if (u.cache_read > 0n)
    H.push({ id: 'CACHE_READ_NOT_DISCOUNTED', apply: (x, o) => ({ usage: { ...x, input: x.input + x.cache_read, cache_read: 0n }, opts: o }) });
  if (u.cache_read > 0n)
    H.push({ id: 'CACHED_TOKENS_DOUBLE_COUNTED', apply: (x, o) => ({ usage: { ...x, input: x.input + x.cache_read }, opts: o }) });
  if (writes > 0n)
    H.push({ id: 'CACHE_WRITE_BILLED_AS_INPUT', apply: (x, o) => ({ usage: { ...x, input: x.input + x.cache_write + x.cache_write_5m + x.cache_write_1h, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n }, opts: o }) });
  if (u.reasoning_tokens > 0n && !u.reasoning_separate)
    H.push({ id: 'REASONING_BILLED_TWICE', apply: (x, o) => ({ usage: { ...x, output: x.output + x.reasoning_tokens }, opts: o }) });
  const thresholds = [...new Set(atoms.filter(hasTier).map((a) => a.tier.gt).filter((t) => t != null))];
  for (const t of thresholds) {
    const T = toCount(t);
    if (T !== null && promptTotal(u) <= T) H.push({ id: `LONG_CONTEXT_TIER_ABOVE_${t}`, forceBasis: T + 1n, apply: (x, o) => ({ usage: x, opts: { ...o, force_basis: T + 1n } }) });
  }
  return H;
}

/** Decompose billed - expected into the most plausible billing interpretations (depth-limited search). */
export function explainVariance(doc, usageRaw, billed30, opts = {}) {
  const u = normalizeUsage(usageRaw);
  const tol30 = parseUsd30(opts.tolerance_usd ?? DEFAULT_TOLERANCE_USD) ?? 0n;
  const relTol = opts.relative_tolerance ? parseUsd30(opts.relative_tolerance) : null;
  const base = priceUsage(doc, u, opts);
  const H = hypotheses(doc, u, opts);
  const depth = Math.max(1, Math.min(4, opts.max_depth ?? 3));
  const results = [];
  const combos = [];
  const rec = (start, chosen) => {
    if (chosen.length) combos.push(chosen);
    if (chosen.length >= depth) return;
    for (let i = start; i < H.length; i++) rec(i + 1, [...chosen, H[i]]);
  };
  rec(0, []);
  for (const combo of combos.slice(0, 600)) {
    let state = { usage: u, opts: { ...opts } };
    for (const h of combo) state = h.apply(state.usage, state.opts);
    const p = basisAwarePrice(doc, state.usage, state.opts);
    if (!p.ok) continue;
    const delta = billed30 - p.expected30;
    const tol = relTol ? (p.expected30 * relTol) / TEN ** BigInt(AMOUNT_SCALE) : tol30;
    results.push({ hypotheses: combo.map((h) => h.id), expected: usd30(p.expected30), residual: usd30(delta), within_tolerance: absBig(delta) <= (tol > tol30 ? tol : tol30), _abs: absBig(delta), _n: combo.length });
  }
  results.sort((a, b) => (a.within_tolerance === b.within_tolerance ? 0 : a.within_tolerance ? -1 : 1) || a._n - b._n || (a._abs < b._abs ? -1 : a._abs > b._abs ? 1 : 0));
  const channelMarkup = [];
  for (const c of Object.keys(doc.channels || {})) {
    const p = priceUsage(doc, u, { ...opts, channel: c });
    if (p.ok && p.expected30 > 0n) channelMarkup.push({ channel: c, status: doc.channels[c].status, expected: usd30(p.expected30), billed_to_expected_ratio: ratio(billed30, p.expected30, 4), within_tolerance: absBig(billed30 - p.expected30) <= tol30 });
  }
  const vendorCh = channelMarkup.find((c) => c.channel === `vendor:${doc.vendor}`);
  return {
    baseline: base.ok ? usd30(base.expected30) : null,
    explained: results.filter((r) => r.within_tolerance).slice(0, 5).map(({ _abs, _n, ...r }) => r),
    nearest: results.filter((r) => !r.within_tolerance).slice(0, 3).map(({ _abs, _n, ...r }) => r),
    channel_matches: channelMarkup.filter((c) => c.within_tolerance),
    markup_vs_vendor: vendorCh ? vendorCh.billed_to_expected_ratio : null,
    searched_interpretations: combos.length,
  };
}

// Tier selection honouring an explicit forced basis (used only by the explainer).
function basisAwarePrice(doc, usage, opts) {
  if (opts.force_basis === undefined) return priceUsage(doc, usage, opts);
  const ch = doc.channels[selectChannel(doc, opts.channel)];
  if (!ch) return { ok: false };
  const patched = { ...doc, channels: { ...doc.channels, [selectChannel(doc, opts.channel)]: { ...ch, atoms: (ch.atoms || []).map((a) => {
    if (!hasTier(a)) return a;
    return inTier(a, opts.force_basis) ? { ...a, tier: null } : { ...a, dim: `__inactive_${a.dim}` };
  }) } } };
  const { force_basis, ...rest } = opts;
  return priceUsage(patched, usage, rest);
}

/** Full receipt reconciliation used by tools, REST and the browser auditor. */
export function reconcile(doc, usageRaw, billed, opts = {}) {
  const u = normalizeUsage(usageRaw);
  const priced = priceUsage(doc, u, opts);
  const billed30 = billed === undefined || billed === null || billed === '' ? null : parseUsd30(billed);
  const tol30 = parseUsd30(opts.tolerance_usd ?? DEFAULT_TOLERANCE_USD) ?? 0n;
  let verdict = billed !== undefined && billed !== null && billed !== '' && billed30 === null ? 'INVALID_BILLED_AMOUNT' : verdictOf(priced, billed30, tol30);
  // Data commitment 'single-source-opt-in' (lib/data-sla.ts): a rate backed by one secondary source can price a plan,
  // but it never decides whether a bill matches, is over or is under. The estimate stays visible; the verdict and the
  // variance are withheld unless the caller opts in with allow_single_source.
  const singleSource = priced.ok ? [...new Set(priced.lines.filter((l) => l.status === 'SECONDARY_SINGLE').map((l) => l.dim))] : [];
  const singleGated = singleSource.length > 0 && !opts.allow_single_source && ['MATCH', 'ABOVE_RATE_CARD', 'BELOW_RATE_CARD'].includes(verdict);
  if (singleGated) verdict = 'UNVERIFIED_RATE';
  const out = {
    verdict, model: doc?.id ?? null, channel: priced.channel, channel_status: priced.channel_status ?? null,
    ...(priced.time_of_day ? { time_of_day: priced.time_of_day } : {}),
    ...(doc?.billed_as ? { billed_as: doc.billed_as } : {}), ...(doc?.vendor_unlisted ? { model_warning: 'NOT_LISTED_BY_VENDOR' } : {}),
    priced_at: opts.at || null, usage_convention: u.convention,
    normalized_usage: Object.fromEntries(['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'cache_write', 'output', 'storage_token_hours'].map((k) => [k, u[k] === null ? null : String(u[k])])),
    basis_prompt_tokens: priced.basis_prompt_tokens ?? null,
    expected_usd: priced.expected30 === null ? null : usd30(priced.expected30),
    expected_usd_display: priced.expected30 === null ? null : roundUsd(priced.expected30, 6),
    known_subtotal_usd: priced.known_subtotal30 !== undefined ? usd30(priced.known_subtotal30) : null,
    billed_usd: billed30 === null ? null : usd30(billed30),
    variance_usd: singleGated || billed30 === null || priced.expected30 === null ? null : usd30(billed30 - priced.expected30),
    ...(singleSource.length ? { single_source_dims: singleSource, single_source_policy: singleGated
      ? 'Rates for these dimensions come from one secondary source: estimate shown, no MATCH/ABOVE/BELOW verdict. Pass allow_single_source=true to reconcile against them anyway.'
      : 'Rates for these dimensions come from one secondary source.' } : {}),
    lines: priced.lines, issues: singleSource.length ? [...priced.issues, 'SINGLE_SOURCE_RATE'] : priced.issues, stale: priced.stale, evidence_newest_at: priced.evidence_newest_at,
    grade: priced.ok && priced.lines.every((l) => (l.status === 'VERIFIED' || l.status === 'AUTHORITATIVE_SINGLE') && !(l.notes || []).includes('PRICE_BEFORE_LEDGER_HISTORY')) ? 'LEDGER' : 'INDICATIVE',
    never_zero_policy: 'Unknown rates stay null; they are never priced as $0 and never produce ABOVE_RATE_CARD.',
  };
  if (!opts.no_explain && billed30 !== null && doc && (verdict === 'ABOVE_RATE_CARD' || verdict === 'BELOW_RATE_CARD' || verdict === 'TIER_UNVERIFIED' || opts.explain))
    out.explanation = explainVariance(doc, usageRaw, billed30, opts);
  return out;
}

// ---------- cache economics ----------
const ttlSeconds = (ttl) => { const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(ttl || '')); return m ? Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : null; };

function currentRate(ch, dim, want, basis, atMs) { const r = rateFor(ch, dim, want, basis, atMs); return r.status === 'OK' ? (r.rate * r.mult) / ONE_MULT : null; }

/**
 * Simulate a reused prefix under every cache TTL the channel sells, plus no cache.
 * input: { prefix_tokens, request_offsets_seconds[] | interval_seconds + requests, channel, now }
 */
export function cacheTtlPlan(doc, input = {}) {
  const channel = selectChannel(doc, input.channel);
  if (!doc || !channel) return { status: doc ? 'CHANNEL_NOT_IN_LEDGER' : 'MODEL_NOT_IN_LEDGER' };
  const ch = doc.channels[channel];
  const prefix = toCount(input.prefix_tokens);
  if (prefix === null || prefix === 0n) return { status: 'INVALID_PREFIX_TOKENS' };
  let offsets = Array.isArray(input.request_offsets_seconds) ? input.request_offsets_seconds.map(Number).filter(Number.isFinite).sort((a, b) => a - b) : null;
  if (!offsets?.length) {
    const n = Math.max(1, Math.min(1_000_000, Number(input.requests ?? 10))), gap = Math.max(0, Number(input.interval_seconds ?? 60));
    offsets = Array.from({ length: n }, (_, i) => i * gap);
  }
  const atMs = input.now ?? Date.now();
  const want = { batch: false, geo: input.geo || 'global', svc: 'standard' };
  const iRate = currentRate(ch, 'input', want, prefix, atMs), rRate = currentRate(ch, 'cache_read', want, prefix, atMs);
  const plans = [];
  if (iRate !== null) plans.push({ strategy: 'NO_CACHE', writes: 0, reads: 0, cost24: BigInt(offsets.length) * prefix * iRate });
  const ttls = [...new Set((ch.atoms || []).filter((a) => a.dim === 'cache_write').map((a) => a.mod?.ttl ?? null))];
  if (!ttls.length && rRate !== null && ch.write_premium === false) ttls.push('auto');
  for (const ttl of ttls) {
    const wRate = ttl === 'auto' ? iRate : currentRate(ch, 'cache_write', { ...want, ttl }, prefix, atMs);
    const secs = ttl === 'auto' ? ttlSeconds(input.auto_ttl ?? '5m') : ttlSeconds(ttl);
    if (wRate === null || rRate === null || secs === null) continue;
    let writes = 0, reads = 0, last = null;
    for (const t of offsets) { if (last === null || t - last > secs) writes++; else reads++; last = t; } // a hit refreshes the TTL
    plans.push({ strategy: `CACHE_${String(ttl).toUpperCase()}`, ttl, writes, reads, cost24: BigInt(writes) * prefix * wRate + BigInt(reads) * prefix * rRate,
      breakeven_reads_per_write: iRate > rRate ? Number(((wRate > iRate ? wRate - iRate : 0n) + (iRate - rRate) - 1n) / (iRate - rRate)) : null });
  }
  const sRate = currentRate(ch, 'cache_storage_hour', want, prefix, atMs);
  if (sRate !== null && rRate !== null && iRate !== null) {
    const hoursNum = Math.max(1, Math.ceil((offsets[offsets.length - 1] - offsets[0]) / 3600) + 1);
    plans.push({ strategy: 'EXPLICIT_CACHE_STORAGE', storage_hours: hoursNum, writes: 1, reads: offsets.length - 1,
      cost24: prefix * iRate + BigInt(offsets.length - 1) * prefix * rRate + prefix * BigInt(hoursNum) * sRate });
  }
  plans.sort((a, b) => (a.cost24 < b.cost24 ? -1 : a.cost24 > b.cost24 ? 1 : 0));
  const none = plans.find((p) => p.strategy === 'NO_CACHE');
  const minCache = doc.min_cacheable_tokens?.value ? toCount(doc.min_cacheable_tokens.value) : null;
  return {
    status: plans.length ? 'OK' : 'UNKNOWN_RATE', model: doc.id, channel, requests: offsets.length, prefix_tokens: prefix.toString(),
    min_cacheable_tokens: minCache === null ? null : minCache.toString(), min_cacheable_source: doc.min_cacheable_tokens?.source ?? null,
    cacheable: minCache === null ? null : prefix >= minCache,
    plans: plans.map((p) => ({ ...p, cost24: undefined, cost_usd: usd30(p.cost24 * ONE_MULT), saving_vs_no_cache_usd: none ? usd30((none.cost24 - p.cost24) * ONE_MULT) : null })),
    recommendation: plans[0]?.strategy ?? null,
  };
}

// ---------- long-context tiers, any horizon (1T and beyond) ----------
export function tierBoundaries(doc, input = {}) {
  const channel = selectChannel(doc, input.channel);
  if (!doc || !channel) return { status: doc ? 'CHANNEL_NOT_IN_LEDGER' : 'MODEL_NOT_IN_LEDGER' };
  const ch = doc.channels[channel];
  const P = toCount(input.prompt_tokens), O = toCount(input.output_tokens ?? 0);
  if (P === null || O === null) return { status: 'INVALID_TOKENS' };
  const price = (p, o) => priceUsage(doc, { input: p, output: o, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n }, { channel, now: input.now });
  const now = price(P, O);
  const thresholds = [...new Set([...(ch.atoms || []).filter(hasTier).flatMap((a) => [a.tier.gt, a.tier.lte]), ...(doc.tier_evidence || []).map((e) => e.threshold)]
    .filter((t) => t != null))].map(toCount).filter((t) => t !== null && t > 0n).sort((a, b) => (a < b ? -1 : 1));
  const ctx = doc.context_window ? toCount(doc.context_window) : null;
  const boundaries = thresholds.map((T) => {
    const below = price(T, O), above = price(T + 1n, O);
    return { threshold_tokens: T.toString(), cost_at_threshold_usd: below.ok ? usd30(below.expected30) : null, cost_one_token_over_usd: above.ok ? usd30(above.expected30) : null,
      jump_usd: below.ok && above.ok ? usd30(above.expected30 - below.expected30) : null,
      trim_tokens_needed: P > T ? (P - T).toString() : '0', saving_if_trimmed_usd: P > T && below.ok && now.ok ? usd30(now.expected30 - below.expected30) : null,
      split_calls_to_stay_under: P > T ? ((P + T - 1n) / T).toString() : '1' };
  });
  return {
    status: now.ok ? (now.tier_unverified ? 'TIER_UNVERIFIED' : 'OK') : 'UNKNOWN_RATE', model: doc.id, channel, prompt_tokens: P.toString(), output_tokens: O.toString(),
    context_window_tokens: ctx === null ? null : ctx.toString(), exceeds_context_window: ctx === null ? null : P > ctx,
    minimum_calls_for_context: ctx === null || ctx === 0n ? null : ((P + ctx - 1n) / ctx).toString(),
    cost_usd: now.ok ? usd30(now.expected30) : null, active_tier: now.lines?.find((l) => l.dim === 'input')?.tier ?? null,
    boundaries, issues: now.issues,
  };
}

/** Cost curve for prompt sizes on a log scale up to `max_tokens` (default 10^12). */
export function horizonCurve(doc, { channel, max_tokens = '1000000000000', output_tokens = '0', now } = {}) {
  const max = toCount(max_tokens) ?? 10n ** 12n; const pts = [];
  for (let p = 1000n; p <= max; p *= 10n) {
    const r = priceUsage(doc, { input: p, output: toCount(output_tokens) ?? 0n, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n }, { channel, now });
    pts.push({ prompt_tokens: p.toString(), cost_usd: r.ok ? usd30(r.expected30) : null, tier_unverified: !!r.tier_unverified });
  }
  return pts;
}

// ---------- rate-card fingerprinting: which model's prices reproduce this bill? ----------
/**
 * entries: catalog index rows with headline atoms h = { input, output, cache_read, cache_write } (USD/1M, tier-free standard).
 * Only rows whose headline is tier-free are compared; tiered models are flagged for full-document checks.
 */
export function fingerprintBill(entries, usageRaw, billed, { relative_tolerance = '0.005', limit = 10 } = {}) {
  const u = normalizeUsage(usageRaw);
  const b = parseUsd30(billed);
  if (!u.ok || b === null) return { status: 'INVALID_INPUT', matches: [] };
  const rel = parseUsd30(relative_tolerance) ?? 0n;
  const out = [];
  for (const e of entries || []) {
    const h = e.h || {};
    const ri = parseRate(h.input), ro = parseRate(h.output);
    if (ri === null || ro === null) continue;
    const rr = h.cache_read != null ? parseRate(h.cache_read) : null, rw = h.cache_write != null ? parseRate(h.cache_write) : null;
    if ((u.cache_read > 0n && rr === null) || ((u.cache_write + u.cache_write_5m + u.cache_write_1h) > 0n && rw === null)) continue;
    const exp = (u.input * ri + u.output * ro + u.cache_read * (rr ?? 0n) + (u.cache_write + u.cache_write_5m + u.cache_write_1h) * (rw ?? 0n)) * ONE_MULT;
    if (exp === 0n) continue;
    const diff = absBig(b - exp);
    const tol = (exp * rel) / TEN ** BigInt(AMOUNT_SCALE);
    if (diff <= tol) out.push({ id: e.id, channel: e.ch, expected_usd: usd30(exp), deviation_ratio: ratio(diff, exp, 6), tiered: !!e.tiered });
  }
  out.sort((x, y) => Number(x.deviation_ratio) - Number(y.deviation_ratio) || x.id.localeCompare(y.id));
  return { status: 'OK', matches: out.slice(0, limit), compared: (entries || []).length };
}
