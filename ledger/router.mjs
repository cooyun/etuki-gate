// Etuki router: choose, for each request, among the models the customer's agent actually supports.
// Goal: fewer billed tokens / dollars without lowering output quality.
//  1. Quality-neutral levers first (same weights): cheaper channel the customer can use, batch or flex when the
//     deadline allows, warm prompt cache, avoiding a long-context price tier.
//  2. A different model only when quality evidence says it is at least `quality_floor` x the baseline:
//     the customer's own eval scores first, the ledger's published benchmark index second. No evidence, no switch.
// Every cost is exact decimal from the ledger kernel. Pure functions: callers pass resolved model documents.
import { priceUsage } from './kernel.mjs';
import { toCount, usd30, parseUsd30 } from './decimal.mjs';

const S30 = 10n ** 30n;
const ZERO = () => ({ input: 0n, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, output: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n });
const U = (o) => ({ ...ZERO(), ...o });
const min = (a, b) => (a < b ? a : b);
const usd = (n) => (n === null || n === undefined ? null : usd30(n));
const pct = (save, base) => (base > 0n ? Number((save * 10000n) / base) / 100 : null);
const ctxOf = (d) => (d?.context_window ? toCount(d.context_window) : null);
const maxOutOf = (d) => (d?.max_output ? toCount(d.max_output) : null);

// ---------- inputs ----------
export function workloadOf(w = {}) {
  const P = toCount(w.prompt_tokens ?? 8000), C = toCount(w.cached_prefix_tokens ?? 0), O = toCount(w.output_tokens ?? 1000), N = toCount(w.requests ?? 1);
  if ([P, C, O, N].includes(null) || C > P || N === 0n) return null;
  return { P, C, O, N, deadline_hours: Number(w.deadline_hours ?? 0) || 0, batch_window_hours: Number(w.batch_window_hours ?? 24) || 24,
    latency_tolerant: !!w.latency_tolerant, geo: String(w.geo || 'global').toLowerCase() };
}
const wlOut = (wl) => ({ prompt_tokens: String(wl.P), cached_prefix_tokens: String(wl.C), output_tokens: String(wl.O), requests: String(wl.N),
  deadline_hours: wl.deadline_hours, geo: wl.geo, latency_tolerant: wl.latency_tolerant });

/** allowed: channel kinds the customer can call, e.g. ['vendor', 'cloud:aws-bedrock', 'openrouter', '*']. Default: the vendor's own API. */
export function channelAllowed(key, allowed) {
  const list = Array.isArray(allowed) && allowed.length ? allowed.map((a) => String(a).toLowerCase()) : ['vendor'];
  return list.some((a) => a === '*' || key === a || key.startsWith(a + ':') || key.endsWith(':' + a));
}
export const channelsOf = (doc, allowed) => Object.keys(doc?.channels || {}).filter((k) => channelAllowed(k, allowed)).sort((a, b) => (a.startsWith('vendor:') ? -1 : b.startsWith('vendor:') ? 1 : a.localeCompare(b)));

/** Quality score: customer's own eval first, then the published benchmark index in the ledger. */
export function scoreOf(doc, scores) {
  if (!doc) return { score: null, basis: null };
  const own = scores?.get?.(doc.id);
  if (Number.isFinite(own)) return { score: own, basis: 'CUSTOMER_EVAL' };
  const q = doc.quality?.intelligence_index;
  return Number.isFinite(Number(q)) && q !== null ? { score: Number(q), basis: 'PUBLISHED_BENCHMARK_INDEX' } : { score: null, basis: null };
}

/** May `cand` replace `base` without lowering quality? Same weights always may. */
export function qualityGate(cand, base, { scores, floor = 1 } = {}) {
  if (cand.id === base.id) return { ok: true, guarantee: 'SAME_WEIGHTS' };
  const a = scoreOf(cand, scores), b = scoreOf(base, scores);
  if (a.score === null || b.score === null) return { ok: false, reason: 'NO_QUALITY_EVIDENCE' };
  if (a.basis !== b.basis) return { ok: false, reason: 'QUALITY_EVIDENCE_NOT_COMPARABLE' };
  return a.score >= floor * b.score ? { ok: true, guarantee: 'EVIDENCE_AT_OR_ABOVE_FLOOR', basis: a.basis, score: a.score, baseline_score: b.score }
    : { ok: false, reason: 'BELOW_QUALITY_FLOOR', score: a.score, baseline_score: b.score };
}

// ---------- exact costs ----------
function priced(doc, channel, u, mods, now) {
  const p = priceUsage(doc, u, { channel, now, batch: !!mods.batch, svc: mods.svc || 'standard', geo: mods.geo || 'global' });
  return p.ok && !p.tier_unverified ? { ok: true, v: p.expected30 } : { ok: false, issue: p.tier_unverified ? 'TIER_UNVERIFIED' : (p.issues || [])[0] || 'UNKNOWN_RATE' };
}
/** Cost of N requests sharing a C-token prefix: first writes (5m), the rest read; falls back to uncached when cache is not priced. */
export function runCost(doc, channel, wl, mods = {}, now) {
  const notes = [];
  const flat = () => priced(doc, channel, U({ input: wl.P, output: wl.O }), mods, now);
  if (wl.C === 0n) { const f = flat(); return f.ok ? { ok: true, total: f.v * wl.N, per: f.v, notes } : { ok: false, issue: f.issue }; }
  const warm = priced(doc, channel, U({ input: wl.P - wl.C, cache_read: wl.C, output: wl.O }), mods, now);
  if (!warm.ok) { const f = flat(); if (!f.ok) return { ok: false, issue: f.issue }; notes.push('CACHE_NOT_PRICED_ON_CHANNEL'); return { ok: true, total: f.v * wl.N, per: f.v, notes }; }
  let cold = priced(doc, channel, U({ input: wl.P - wl.C, cache_write_5m: wl.C, output: wl.O }), mods, now);
  if (!cold.ok) { cold = flat(); notes.push('FIRST_REQUEST_UNCACHED'); if (!cold.ok) return { ok: false, issue: cold.issue }; }
  const total = cold.v + warm.v * (wl.N - 1n);
  return { ok: true, total, per: total / wl.N, notes };
}
/** Service variants a channel publishes and the workload can use. */
export function variantsFor(doc, channel, wl) {
  const atoms = (doc.channels?.[channel]?.atoms || []).filter((a) => a.to == null && a.dim === 'input');
  const svcs = new Set(atoms.map((a) => a.mod?.svc || 'standard'));
  const out = [{ batch: false, svc: 'standard', geo: wl.geo, label: 'standard' }];
  if (atoms.some((a) => a.mod?.batch) && wl.deadline_hours >= wl.batch_window_hours) out.push({ batch: true, svc: 'standard', geo: wl.geo, label: 'batch' });
  if (svcs.has('flex') && wl.latency_tolerant) out.push({ batch: false, svc: 'flex', geo: wl.geo, label: 'flex' });
  return out;
}

function fits(doc, wl, isBaseline) {
  const c = ctxOf(doc), o = maxOutOf(doc);
  if (c !== null && wl.P + wl.O > c) return { ok: false, reason: 'EXCEEDS_CONTEXT_WINDOW' };
  if (o !== null && wl.O > o) return { ok: false, reason: 'EXCEEDS_MAX_OUTPUT' };
  if (c === null && !isBaseline) return { ok: false, reason: 'CONTEXT_WINDOW_UNKNOWN' };
  return { ok: true };
}

// ---------- 1. core selection (auto_route_task_by_quality_tier) ----------
export function selectRoute({ docs, baseline, wl, scores = new Map(), floor = 1, allowed, now }) {
  const base = baseline || null;
  if (!base) return { status: 'NEEDS_BASELINE', note: 'Pass current_model (or baseline_model), or quality scores for the supported models, so "no lower quality" has a reference.' };
  const baseCh = channelsOf(base, allowed)[0] || `vendor:${base.vendor}`;
  const baseCost = runCost(base, baseCh, wl, { geo: wl.geo }, now);
  const options = [], excluded = [];
  const pool = docs.some((d) => d.id === base.id) ? docs : [base, ...docs];
  for (const d of pool) {
    const g = qualityGate(d, base, { scores, floor });
    if (!g.ok) { excluded.push({ model: d.id, reason: g.reason, score: g.score ?? null, baseline_score: g.baseline_score ?? null }); continue; }
    const f = fits(d, wl, d.id === base.id);
    if (!f.ok) { excluded.push({ model: d.id, reason: f.reason }); continue; }
    const chs = channelsOf(d, allowed);
    if (!chs.length) { excluded.push({ model: d.id, reason: 'NO_ALLOWED_CHANNEL' }); continue; }
    for (const ch of chs) for (const v of variantsFor(d, ch, wl)) {
      const c = runCost(d, ch, wl, v, now);
      if (!c.ok) { excluded.push({ model: d.id, channel: ch, variant: v.label, reason: c.issue }); continue; }
      options.push({ doc: d, channel: ch, variant: v.label, guarantee: g.guarantee, quality_basis: g.basis ?? 'SAME_WEIGHTS', total: c.total, per: c.per, notes: c.notes });
    }
  }
  options.sort((a, b) => (a.total < b.total ? -1 : a.total > b.total ? 1 : (a.guarantee === 'SAME_WEIGHTS' ? -1 : 1)));
  const pick = options[0] || null;
  const levers = [];
  if (pick) {
    if (pick.doc.id !== base.id) levers.push('MODEL_SWITCH_WITH_QUALITY_EVIDENCE');
    if (pick.channel !== baseCh) levers.push('CHEAPER_CHANNEL_SAME_WEIGHTS');
    if (pick.variant === 'batch') levers.push('BATCH_WITHIN_DEADLINE');
    if (pick.variant === 'flex') levers.push('FLEX_SERVICE_TIER');
    if (wl.C > 0n && !pick.notes.includes('CACHE_NOT_PRICED_ON_CHANNEL')) levers.push('WARM_PROMPT_CACHE');
  }
  const save = pick && baseCost.ok ? baseCost.total - pick.total : null;
  return {
    status: pick ? 'OK' : 'NO_ELIGIBLE_ROUTE', workload: wlOut(wl), quality_floor: floor,
    baseline: { model: base.id, channel: baseCh, total_usd: baseCost.ok ? usd(baseCost.total) : null, per_request_usd: baseCost.ok ? usd(baseCost.per) : null, issue: baseCost.ok ? null : baseCost.issue },
    decision: pick ? { model: pick.doc.id, channel: pick.channel, variant: pick.variant, total_usd: usd(pick.total), per_request_usd: usd(pick.per),
      saving_usd: save === null ? null : usd(save), saving_pct: save === null ? null : pct(save, baseCost.total), quality_guarantee: pick.guarantee,
      quality_basis: pick.quality_basis, levers, notes: pick.notes } : null,
    ranked: options.slice(0, 12).map((o) => ({ model: o.doc.id, channel: o.channel, variant: o.variant, total_usd: usd(o.total), quality_guarantee: o.guarantee })),
    excluded: excluded.slice(0, 40),
  };
}

// ---------- 2. same-weights failover ----------
export function sameWeightsFailover({ doc, wl, allowed, now }) {
  const chain = [];
  for (const ch of channelsOf(doc, allowed)) {
    const c = runCost(doc, ch, wl, { geo: wl.geo }, now);
    chain.push({ channel: ch, status: doc.channels[ch].status, total_usd: c.ok ? usd(c.total) : null, per_request_usd: c.ok ? usd(c.per) : null, issue: c.ok ? null : c.issue, _t: c.ok ? c.total : null });
  }
  const ok = chain.filter((x) => x._t !== null).sort((a, b) => (a._t < b._t ? -1 : 1));
  const first = ok[0]?._t ?? null;
  return { status: ok.length ? 'OK' : 'NO_PRICED_CHANNEL', model: doc.id, workload: wlOut(wl), quality: 'SAME_WEIGHTS_ON_EVERY_STEP',
    chain: [...ok, ...chain.filter((x) => x._t === null)].map(({ _t, ...x }, i) => ({ order: i + 1, ...x, premium_vs_first_usd: _t !== null && first !== null ? usd(_t - first) : null })),
    note: 'Different channels can apply different safety filters, rate limits and regional data handling; the weights and published price are what this compares.' };
}

// ---------- 3. switch penalty (cache-aware stickiness) ----------
export function switchPenalty({ from, to, prefix, newTokens, output, turns = 20, timeoutRateFrom = 0, timeoutRateTo = 0, allowed, now }) {
  const chA = channelsOf(from, allowed)[0], chB = channelsOf(to, allowed)[0];
  if (!chA || !chB) return { status: 'NO_ALLOWED_CHANNEL' };
  const warm = (d, ch) => priced(d, ch, U({ input: newTokens, cache_read: prefix, output }), {}, now);
  const cold = (d, ch) => { const c = priced(d, ch, U({ input: newTokens, cache_write_5m: prefix, output }), {}, now); return c.ok ? c : priced(d, ch, U({ input: newTokens + prefix, output }), {}, now); };
  const aW = warm(from, chA), bC = cold(to, chB); let bW = warm(to, chB);
  if (!bW.ok) bW = priced(to, chB, U({ input: newTokens + prefix, output }), {}, now);
  if (!aW.ok || !bC.ok || !bW.ok) return { status: 'UNKNOWN_RATE', issue: [aW, bC, bW].find((x) => !x.ok).issue };
  const M = 1000000n;
  // A timeout forces a retry at the same model's own cost; expected cost per completed turn scales by 1/(1 - timeout_rate).
  // At rate 0 the factor is exactly 1 (M/M), so this reduces to the original undiscounted per-turn costs below.
  const tFrom = BigInt(Math.round(Math.max(0, Math.min(0.99, timeoutRateFrom)) * 1e6));
  const tTo = BigInt(Math.round(Math.max(0, Math.min(0.99, timeoutRateTo)) * 1e6));
  const effA = aW.v * M / (M - tFrom), effBC = bC.v * M / (M - tTo), effBW = bW.v * M / (M - tTo);
  const curve = []; let breakEven = null;
  for (let k = 1; k <= Math.min(500, turns); k++) {
    const stay = effA * BigInt(k), sw = effBC + effBW * BigInt(k - 1);
    if (breakEven === null && sw < stay) breakEven = k;
    if (k <= 10 || k === turns) curve.push({ turns: k, stay_usd: usd(stay), switch_usd: usd(sw) });
  }
  return { status: 'OK', from: from.id, to: to.id, prefix_tokens: String(prefix), per_turn: { stay_warm_usd: usd(aW.v), switch_first_turn_cold_usd: usd(bC.v), switch_then_warm_usd: usd(bW.v) },
    timeout_rate_from: timeoutRateFrom, timeout_rate_to: timeoutRateTo,
    ...((timeoutRateFrom || timeoutRateTo) ? { per_turn_effective: { stay_warm_usd: usd(effA), switch_first_turn_cold_usd: usd(effBC), switch_then_warm_usd: usd(effBW) } } : {}),
    break_even_turns: breakEven, recommendation: breakEven === null ? 'STAY: switching never pays back within the horizon' : `SWITCH only if the session continues for at least ${breakEven} more turns`, curve };
}

// ---------- 4. cascade break-even ----------
export function cascade({ cheap, strong, wl, acceptance = null, checkTokens = 0n, timeoutRateCheap = 0, allowed, now }) {
  const cs = runCost(cheap, channelsOf(cheap, allowed)[0], wl, {}, now), cb = runCost(strong, channelsOf(strong, allowed)[0], wl, {}, now);
  if (!cs.ok || !cb.ok) return { status: 'UNKNOWN_RATE', issue: (!cs.ok ? cs : cb).issue };
  const chk = checkTokens > 0n ? priced(cheap, channelsOf(cheap, allowed)[0], U({ input: wl.O + checkTokens, output: 64n }), {}, now) : { ok: true, v: 0n };
  const tryCost = cs.per + (chk.ok ? chk.v : 0n);
  const M = 1000000n;
  // Share of cheap-model attempts that time out: that attempt's cost is wasted and the request always falls back to strong,
  // on top of the normal try/accept/escalate path for the rest. At rate 0 this reduces exactly to the original formulas.
  const t = BigInt(Math.round(Math.max(0, Math.min(0.99, timeoutRateCheap)) * 1e6));
  const be = cb.per > 0n ? Number((t * cs.per + (M - t) * tryCost) * M / ((M - t) * cb.per)) / 1e6 : null; // acceptance rate needed to break even
  const out = { status: 'OK', cheap: cheap.id, strong: strong.id, timeout_rate_cheap: timeoutRateCheap, per_request: { cheap_usd: usd(cs.per), check_usd: usd(chk.ok ? chk.v : 0n), strong_usd: usd(cb.per) },
    break_even_acceptance_rate: be, quality: 'Each final answer is either a cheap answer that passed your acceptance check or the strong model\u2019s answer; quality holds only if the check is as strict as your users.' };
  if (acceptance !== null) {
    const p = BigInt(Math.round(Math.max(0, Math.min(1, acceptance)) * 1e6));
    const exp = (t * (cs.per + cb.per)) / M + ((M - t) * tryCost) / M + ((M - t) * (M - p) * cb.per) / (M * M);
    Object.assign(out, { acceptance_rate: acceptance, expected_per_request_usd: usd(exp), saving_per_request_usd: usd(cb.per - exp), saving_pct: pct(cb.per - exp, cb.per), worth_it: exp < cb.per });
  }
  return out;
}

// ---------- 5. shadow evaluation plan ----------
function zOf(p) { // inverse standard normal (Acklam), enough for planning
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const q = Math.min(Math.max(p, 1e-9), 1 - 1e-9);
  if (q < 0.02425) { const r = Math.sqrt(-2 * Math.log(q)); return (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1); }
  if (q > 1 - 0.02425) return -zOf(1 - q);
  const r = q - 0.5, s = r * r;
  return (((((a[0] * s + a[1]) * s + a[2]) * s + a[3]) * s + a[4]) * s + a[5]) * r / (((((b[0] * s + b[1]) * s + b[2]) * s + b[3]) * s + b[4]) * s + 1);
}
export function shadowEvalPlan({ baseline, candidate, judge = null, wl, passRate = 0.9, margin = 0.02, alpha = 0.05, power = 0.8, dailyRequests = 0, allowed, now }) {
  const z = zOf(1 - alpha) + zOf(power);
  const n = Math.ceil((z * z * 2 * passRate * (1 - passRate)) / (margin * margin));
  const one = { ...wl, N: 1n };
  const cb = runCost(baseline, channelsOf(baseline, allowed)[0], one, {}, now), cc = runCost(candidate, channelsOf(candidate, allowed)[0], one, {}, now);
  if (!cb.ok || !cc.ok) return { status: 'UNKNOWN_RATE', issue: (!cb.ok ? cb : cc).issue };
  const cj = judge ? runCost(judge, channelsOf(judge, allowed)[0], { ...one, P: wl.O * 2n + 500n, C: 0n, O: 200n }, {}, now) : { ok: true, per: 0n };
  const perSample = cb.per + cc.per + (cj.ok ? cj.per : 0n);
  const evalCost = perSample * BigInt(n);
  const savePer = cb.per - cc.per;
  const payback = savePer > 0n && dailyRequests > 0 ? Number((evalCost * 100n) / (savePer * BigInt(Math.round(dailyRequests)))) / 100 : null;
  return { status: 'OK', test: 'one-sided non-inferiority on task pass rate', baseline: baseline.id, candidate: candidate.id,
    assumptions: { baseline_pass_rate: passRate, margin, alpha, power }, samples_per_model: n,
    cost: { per_sample_usd: usd(perSample), total_usd: usd(evalCost), judge: judge?.id ?? 'none (deterministic checks)' },
    saving_per_request_usd: usd(savePer), payback_days: payback,
    decision_rule: `Switch only if candidate pass rate minus baseline pass rate, lower ${Math.round((1 - alpha) * 100)}% bound, is above -${margin}.` };
}

// ---------- 6. replay savings (counterfactual, lever attribution) ----------
export function replay({ records, supportedDocs, lookup, baseline, floor, scores, allowed, now, deadlineHours = 0, latencyTolerant = false }) {
  const byLever = {}; let before = 0n, after = 0n, priced = 0, skipped = 0; const samples = [];
  const docs = supportedDocs;
  for (const r of records) {
    const actual = lookup.get(r.model_id);
    if (!actual || !r.usage) { skipped++; continue; }
    const C = r.usage.cache_read, P = r.usage.input + C + r.usage.cache_write, O = r.usage.output;
    const wl = { P, C, O, N: 1n, deadline_hours: deadlineHours, batch_window_hours: 24, latency_tolerant: latencyTolerant, geo: 'global' };
    const ch = r.channel && actual.channels[r.channel] ? r.channel : channelsOf(actual, ['*'])[0];
    const asIs = runCost(actual, ch, wl, {}, now);
    if (!asIs.ok) { skipped++; continue; }
    const sel = selectRoute({ docs, baseline: baseline || actual, wl, scores, floor, allowed, now });
    const pick = sel.decision ? parseUsd30(sel.decision.total_usd) : null;
    const lever = sel.decision ? (sel.decision.levers.find((l) => l !== 'WARM_PROMPT_CACHE') || 'NONE') : 'NONE';
    const next = pick !== null && pick < asIs.total ? pick : asIs.total;
    before += asIs.total; after += next; priced++;
    byLever[lever] = (byLever[lever] || 0n) + (asIs.total - next);
    if (samples.length < 10 && next < asIs.total) samples.push({ model: actual.id, to: sel.decision.model, channel: sel.decision.channel, variant: sel.decision.variant, saving_usd: usd(asIs.total - next) });
  }
  return { status: priced ? 'OK' : 'NOTHING_PRICED', records_priced: priced, records_skipped: skipped, as_billed_estimate_usd: usd(before), routed_usd: usd(after),
    saving_usd: usd(before - after), saving_pct: pct(before - after, before), saving_by_lever_usd: Object.fromEntries(Object.entries(byLever).map(([k, v]) => [k, usd(v)])), examples: samples };
}

// ---------- 7. deadline tiering ----------
export function deadlineTiering({ docs, wl, allowed, now }) {
  const rows = [];
  for (const d of docs) for (const ch of channelsOf(d, allowed)) {
    const atoms = (d.channels[ch].atoms || []).filter((a) => a.to == null && a.dim === 'input');
    const variants = [{ label: 'standard', batch: false, svc: 'standard' }];
    if (atoms.some((a) => a.mod?.batch)) variants.push({ label: 'batch', batch: true, svc: 'standard' });
    for (const s of new Set(atoms.map((a) => a.mod?.svc).filter((s) => s && s !== 'standard'))) variants.push({ label: s, batch: false, svc: s });
    for (const v of variants) {
      const c = runCost(d, ch, wl, { ...v, geo: wl.geo }, now);
      const feasible = v.label === 'batch' ? wl.deadline_hours >= wl.batch_window_hours : v.label === 'flex' ? wl.latency_tolerant : true;
      rows.push({ model: d.id, channel: ch, tier: v.label, feasible, total_usd: c.ok ? usd(c.total) : null, issue: c.ok ? null : c.issue, _t: c.ok ? c.total : null });
    }
  }
  const best = rows.filter((r) => r.feasible && r._t !== null).sort((a, b) => (a._t < b._t ? -1 : 1))[0] || null;
  return { status: best ? 'OK' : 'NO_FEASIBLE_TIER', workload: wlOut(wl), pick: best && { model: best.model, channel: best.channel, tier: best.tier, total_usd: best.total_usd },
    tiers: rows.map(({ _t, ...r }) => r), quality: 'Same weights per model; service tiers change latency and availability, not the model.' };
}

// ---------- 8. context: trim vs split vs switch ----------
export function contextPlan({ doc, others, wl, sharedPrefix = 0n, scores, floor = 1, allowed, now }) {
  const ch = channelsOf(doc, allowed)[0];
  if (!ch) return { status: 'NO_ALLOWED_CHANNEL' };
  const ctx = ctxOf(doc);
  const thresholds = [...new Set((doc.channels[ch].atoms || []).filter((a) => a.to == null && a.tier?.gt).map((a) => String(a.tier.gt)))].map(BigInt).sort((a, b) => (a < b ? -1 : 1));
  const opts = [];
  const one = (P, k = 1n) => runCost(doc, ch, { ...wl, P, C: min(wl.C, P), N: k }, {}, now);
  if (ctx === null || wl.P + wl.O <= ctx) { const c = one(wl.P); if (c.ok) opts.push({ option: 'AS_IS', model: doc.id, calls: 1, total: c.total }); }
  const cliff = thresholds.filter((t) => t < wl.P).pop();
  if (cliff) { const c = one(cliff); if (c.ok) opts.push({ option: 'TRIM_TO_TIER_BOUNDARY', model: doc.id, calls: 1, tokens_removed: String(wl.P - cliff), total: c.total, caveat: 'Removes content: only if the removed part is not needed for the answer.' }); }
  const cap = min(ctx === null ? wl.P : ctx - wl.O, thresholds.find((t) => t < wl.P) ?? wl.P);
  if (cap > sharedPrefix && (wl.P > cap)) {
    const per = cap - sharedPrefix, body = wl.P - sharedPrefix, k = (body + per - 1n) / per;
    const c = runCost(doc, ch, { ...wl, P: sharedPrefix + (body + k - 1n) / k, C: sharedPrefix, N: k }, {}, now);
    if (c.ok) opts.push({ option: 'SPLIT_CALLS', model: doc.id, calls: Number(k), total: c.total, caveat: 'Each call sees part of the document; needs a merge step for cross-part questions.' });
  }
  for (const o of others || []) {
    if (o.id === doc.id) continue;
    const g = qualityGate(o, doc, { scores, floor }); const oc = ctxOf(o); const och = channelsOf(o, allowed)[0];
    if (!g.ok || !och || oc === null || wl.P + wl.O > oc) continue;
    const c = runCost(o, och, wl, {}, now);
    if (c.ok) opts.push({ option: 'SWITCH_MODEL', model: o.id, calls: 1, total: c.total, quality_guarantee: g.guarantee });
  }
  opts.sort((a, b) => (a.total < b.total ? -1 : 1));
  return { status: opts.length ? 'OK' : 'NO_OPTION', model: doc.id, context_window: ctx === null ? null : String(ctx), tier_thresholds: thresholds.map(String),
    options: opts.map((o) => ({ ...o, total_usd: usd(o.total), total: undefined })), recommendation: opts[0]?.option ?? null };
}

// ---------- 9. output budget guard ----------
export function outputBudget({ docs, wl, budgetUsd, allowed, now }) {
  const B = parseUsd30(budgetUsd, false);
  if (B === null) return { status: 'INVALID_BUDGET' };
  const rows = [];
  for (const d of docs) {
    const ch = channelsOf(d, allowed)[0]; if (!ch) continue;
    const base = U({ input: wl.P - wl.C, cache_read: wl.C });
    const p0 = priced(d, ch, base, {}, now), p1 = priced(d, ch, { ...base, output: 1000000n }, {}, now);
    if (!p0.ok || !p1.ok) { rows.push({ model: d.id, channel: ch, issue: (!p0.ok ? p0 : p1).issue }); continue; }
    const rate = p1.v - p0.v; // per 1M output tokens at this prompt size (tier-aware)
    let maxOut = B > p0.v && rate > 0n ? ((B - p0.v) * 1000000n) / rate : 0n;
    const limits = [maxOutOf(d), ctxOf(d) !== null ? ctxOf(d) - wl.P : null].filter((x) => x !== null && x >= 0n);
    for (const l of limits) maxOut = min(maxOut, l);
    rows.push({ model: d.id, channel: ch, prompt_cost_usd: usd(p0.v), output_usd_per_1m_at_this_prompt: usd(rate), recommended_max_tokens: String(maxOut),
      fits_requested_output: maxOut >= wl.O, note: 'Reasoning/thinking tokens are billed as output and count against max_tokens on most APIs.' });
  }
  return { status: rows.length ? 'OK' : 'NO_ALLOWED_CHANNEL', budget_usd: usd30(B), workload: wlOut(wl), models: rows };
}

// ---------- 10. compile policy ----------
const apiId = (d) => {
  const slug = d.id.split('/').slice(1).join('/');
  const alias = (d.aliases || []).find((a) => /^[a-z0-9][a-z0-9.:-]*$/i.test(a) && !a.includes('/') && a.toLowerCase().replace(/[._]/g, '-') === slug);
  return { id: alias || slug, source: alias ? 'ledger alias' : 'ledger slug (verify with discover_and_probe_account_models)' };
};
export function compilePolicy({ ordered, formats = ['litellm', 'openrouter', 'vercel-ai-sdk', 'cloudflare-ai-gateway'], name = 'etuki-route' }) {
  const list = ordered.map((d) => ({ d, api: apiId(d) }));
  const out = { status: list.length ? 'OK' : 'NO_MODELS', order: list.map((x) => ({ model: x.d.id, api_id: x.api.id, api_id_source: x.api.source })) };
  if (formats.includes('litellm')) {
    const names = list.map((x, i) => `${name}-${i + 1}`);
    out.litellm_yaml = ['model_list:', ...list.flatMap((x, i) => [`  - model_name: ${names[i]}`, '    litellm_params:', `      model: ${x.d.vendor}/${x.api.id}`, `      api_key: os.environ/${x.d.vendor.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`]),
      'router_settings:', '  num_retries: 1', `  fallbacks: [{"${names[0]}": [${names.slice(1).map((n) => `"${n}"`).join(', ')}]}]`].join('\n');
  }
  if (formats.includes('openrouter')) out.openrouter_request = { models: list.map((x) => x.d.id), route: 'fallback' };
  if (formats.includes('vercel-ai-sdk')) out.vercel_ai_sdk_ts = [
    "import { generateText } from 'ai';",
    ...[...new Set(list.map((x) => x.d.vendor))].map((v) => `import { ${v.replace(/[^a-z0-9]/gi, '')} } from '@ai-sdk/${v}';`),
    `const ROUTE = [${list.map((x) => `${x.d.vendor.replace(/[^a-z0-9]/gi, '')}('${x.api.id}')`).join(', ')}];`,
    'export async function routed(args) {', '  let last;', '  for (const model of ROUTE) { try { return await generateText({ ...args, model }); } catch (e) { last = e; } }', '  throw last;', '}'].join('\n');
  if (formats.includes('cloudflare-ai-gateway')) out.cloudflare_ai_gateway_universal = list.map((x) => ({ provider: x.d.vendor, endpoint: 'chat/completions', headers: { Authorization: `Bearer <${x.d.vendor.toUpperCase()}_API_KEY>` }, query: { model: x.api.id } }));
  out.note = 'Order is the routing decision; every entry is one of the supported models you passed. Keep your existing keys; Etuki never sees them.';
  return out;
}

// ---------- 11. fleet mix ----------
export function fleetMix({ classes, docs, scores, floor, allowed, now, days = 30 }) {
  let before = 0n, after = 0n; const rows = [];
  for (const k of classes) {
    const sel = selectRoute({ docs, baseline: k.baseline, wl: k.wl, scores, floor, allowed, now });
    const b = sel.baseline?.total_usd ? parseUsd30(sel.baseline.total_usd) : null, a = sel.decision ? parseUsd30(sel.decision.total_usd) : b;
    if (b === null) { rows.push({ class: k.name, status: sel.status, issue: sel.baseline?.issue ?? null }); continue; }
    const per = BigInt(days);
    before += b * per; after += (a ?? b) * per;
    rows.push({ class: k.name, baseline: sel.baseline.model, route: sel.decision ? `${sel.decision.model} @ ${sel.decision.channel} (${sel.decision.variant})` : sel.baseline.model,
      daily_before_usd: usd(b), daily_after_usd: usd(a ?? b), levers: sel.decision?.levers ?? [], quality_guarantee: sel.decision?.quality_guarantee ?? 'SAME_WEIGHTS' });
  }
  return { status: rows.length ? 'OK' : 'NO_CLASSES', horizon_days: days, before_usd: usd(before), after_usd: usd(after), saving_usd: usd(before - after), saving_pct: pct(before - after, before), classes: rows };
}
