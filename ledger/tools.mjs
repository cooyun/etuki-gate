// Handlers for the 13 tools. Pure: all I/O goes through ctx, so the same code runs in the Worker,
// the stdio package (with a verified local pack) and tests.
//
// ctx = { now, plan:{id,limits}, getModel(query) -> {doc, resolution}, index() -> entries, radar() -> rows,
//         facts() -> obj, ext:{ auditPromptCachePayload?, attributeTeamSpendWaste?, legacy?(name,args) } }
import { reconcile, priceUsage, normalizeUsage, cacheTtlPlan, tierBoundaries, horizonCurve, fingerprintBill, selectChannel } from './kernel.mjs';
import { toCount, usd30, parseRate, ONE_MULT, ratio, parseUsd30, absBig } from './decimal.mjs';
import { similarity, canonicalVendor } from './resolve.mjs';
import { sha256Hex, stableStringify } from './hash-utils.mjs';
import { TOOL_NAMES } from './tool-defs.mjs';
import { auditTeam, parseExport } from './audit.mjs';
import { routerHandlers } from './router-tools.mjs';
import { suiteHandlers } from './suites.mjs';
import { ledgerHandlers } from './ledger-tools.mjs';
import { decorateTaskEconomics } from './task-economics.mjs';
import { trustHandlers } from './trust-tools.mjs';

const DAY = 86400e3;
const base = (tool, ctx, extra = {}) => ({ tool_executed: tool, plan: ctx.plan?.id || 'free', evaluated_at: new Date(ctx.now).toISOString(), ...extra });
const notFound = (tool, ctx, q, res) => base(tool, ctx, { status: 'MODEL_NOT_IN_LEDGER', query: q, candidates: (res?.candidates || []).slice(0, 5).map((c) => ({ id: c.id, score: c.score ?? null, status: c.st ?? null })),
  note: 'Unknown is never priced as $0. Pass one of the candidate ids, or search with list_supported_models.' });
const resolutionOut = (r) => ({ query: r.query, resolved_id: r.doc?.id ?? null, confidence: r.confidence ?? null, method: r.method ?? null });

function usageFromArgs(a) {
  if (a.usage && typeof a.usage === 'object') return a.usage;
  if (a.prompt_tokens !== undefined || a.completion_tokens !== undefined) return { prompt_tokens: a.prompt_tokens ?? 0, completion_tokens: a.completion_tokens ?? 0, prompt_tokens_details: { cached_tokens: a.cached_tokens ?? 0 } };
  return { input_tokens: a.input_tokens ?? 0, output_tokens: a.output_tokens ?? 0, cache_read_input_tokens: a.cache_read_tokens ?? a.cache_read_input_tokens ?? 0, cache_creation_input_tokens: a.cache_write_tokens ?? a.cache_creation_input_tokens ?? 0 };
}
function atAllowed(ctx, at) {
  if (!at) return null;
  const t = Date.parse(at); if (!Number.isFinite(t)) return 'INVALID_AT';
  const lim = ctx.plan?.limits?.time_machine_days;
  if (lim !== null && lim !== undefined && ctx.now - t > lim * DAY) return `TIME_MACHINE_LIMIT_${lim}_DAYS`;
  return null;
}
const zeroUsage = (extra = {}) => ({ input: 0n, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, output: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n, ...extra });
function headlineCost(e, prompt, output, cachedPrefix = 0n) {
  const ri = parseRate(e.h?.input), ro = parseRate(e.h?.output); if (ri === null || ro === null) return null;
  const rr = e.h?.cache_read != null ? parseRate(e.h.cache_read) : null;
  const cached = rr === null ? 0n : cachedPrefix;
  return ((prompt - cached) * ri + output * ro + cached * (rr ?? 0n)) * ONE_MULT;
}

// ---------- folding ----------
export function foldContext(text, maxRepeat = 2) {
  let s = String(text || '');
  const before = s.length; const ops = {};
  const bump = (k, n = 1) => { ops[k] = (ops[k] || 0) + n; };
  s = s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, () => { bump('ansi'); return ''; });
  s = s.replace(/[A-Za-z0-9+/=]{400,}/g, (m) => { bump('base64'); return `[base64 ${m.length} chars fnv:${fnv(m)}]`; });
  s = s.replace(/(^|\n)(\s*[\[{][\s\S]{200,20000}?[\]}])(?=\n|$)/g, (m, pre, j) => { try { const min = JSON.stringify(JSON.parse(j)); if (min.length < j.length) { bump('json_minified'); return pre + min; } } catch {} return m; });
  const lines = s.split('\n'); const out = []; let last = null, run = 0;
  const flush = () => { if (run > maxRepeat) { out.push(`[… previous line repeated ${run - maxRepeat} more times]`); bump('repeated_lines', run - maxRepeat); } };
  for (const line of lines) {
    const norm = line.replace(/\b\d{2}:\d{2}:\d{2}(\.\d+)?\b/g, 'T').replace(/\b0x[0-9a-f]+\b/gi, 'X').trimEnd();
    if (norm === last) { run++; if (run <= maxRepeat) out.push(line); continue; }
    flush(); last = norm; run = 1; out.push(line.replace(/[ \t]+$/, ''));
  }
  flush();
  let folded = out.join('\n');
  folded = folded.replace(/((?:^\s+at .+\n){6,})/gm, (m) => { const ls = m.trimEnd().split('\n'); bump('stack_frames', ls.length - 4); return [...ls.slice(0, 3), `    [… ${ls.length - 4} frames folded]`, ls[ls.length - 1]].join('\n') + '\n'; });
  folded = folded.replace(/\n{3,}/g, '\n\n');
  if (folded.length >= before) return { text: String(text || ''), chars_before: before, chars_after: before, operations: {}, note: 'Nothing to fold profitably.' };
  return { text: folded, chars_before: before, chars_after: folded.length, operations: ops };
}
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); }
const estTokens = (chars) => BigInt(Math.ceil(chars / 4));

// ---------- handlers ----------
const H = {};

H.list_supported_models = async (a, ctx) => {
  const idx = await (ctx.allIndex || ctx.index)();
  const q = String(a.query || '').trim(); const prov = a.provider && a.provider !== 'all' ? canonicalVendor(a.provider) : null;
  const minCtx = a.min_context ? toCount(a.min_context) : null;
  let rows = idx.filter((e) => (!prov || e.vendor === prov) && (!a.channel || e.ch === a.channel || String(e.ch || '').endsWith(a.channel))
    && (!minCtx || (e.ctx && toCount(e.ctx) >= minCtx)) && (a.status !== 'verified' || e.st === 'VERIFIED') && (a.status !== 'ledger' || ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(e.st)));
  if (q) rows = rows.map((e) => ({ e, s: Math.max(similarity(q, e.id), similarity(q, e.name || ''), ...(e.aliases || []).map((x) => similarity(q, x))) })).filter((x) => x.s > 0.3).sort((x, y) => y.s - x.s).map((x) => ({ ...x.e, score: Number(x.s.toFixed(3)) }));
  else rows = rows.sort((x, y) => (y.pop || 0) - (x.pop || 0) || x.id.localeCompare(y.id));
  const offset = Math.max(0, Number(a.offset || 0)); const limit = Math.max(1, Math.min(200, Number(a.limit || 25)));
  const facts = await ctx.facts().catch(() => null);
  return base('list_supported_models', ctx, { status: 'OK', total_in_ledger: idx.length, total_matched: rows.length, offset, limit, next_offset: offset + limit < rows.length ? offset + limit : null,
    data_epoch: facts?.data_epoch ?? null, models: rows.slice(offset, offset + limit).map((e) => ({ id: e.id, name: e.name, vendor: e.vendor, status: e.st, default_channel: e.ch, channels: e.chs,
      context_window: e.ctx, release_date: e.rel, tiered_pricing: e.tiered, headline_usd_per_1m: e.h, score: e.score })) });
};

H.reconcile_usage_receipt = async (a, ctx) => {
  const lim = atAllowed(ctx, a.at); if (lim) return base('reconcile_usage_receipt', ctx, { status: lim });
  const r = await ctx.getModel(a.model);
  if (!r.doc) return notFound('reconcile_usage_receipt', ctx, a.model, r);
  const opts = { channel: a.channel || 'auto', at: a.at, geo: a.inference_geo, batch: !!a.batch, svc: a.service_tier, tolerance_usd: a.tolerance_usd, explain: !!a.explain, now: ctx.now, max_depth: ctx.plan?.limits?.explain_depth ?? 2, allow_single_source: a.allow_single_source === true };
  const usage = usageFromArgs(a);
  const rec = reconcile(r.doc, usage, a.actual_billed_usd, opts);
  const out = base('reconcile_usage_receipt', ctx, { status: rec.verdict, resolution: resolutionOut(r), ...rec });
  if (a.actual_billed_usd && ['ABOVE_RATE_CARD', 'BELOW_RATE_CARD'].includes(rec.verdict)) {
    const fp = fingerprintBill(await ctx.index(), usage, a.actual_billed_usd, { limit: ctx.plan?.limits?.fingerprint_matches ?? 3 });
    out.bill_fingerprint = { note: 'Models whose headline rate cards reproduce the billed amount exactly.', matches: fp.matches };
  }
  return out;
};

H.analyze_same_model_cache = async (a, ctx) => {
  const lim = atAllowed(ctx, a.at); if (lim) return base('analyze_same_model_cache', ctx, { status: lim });
  const r = await ctx.getModel(a.model); if (!r.doc) return notFound('analyze_same_model_cache', ctx, a.model, r);
  const u = normalizeUsage(a.usage || {}); if (!u.ok) return base('analyze_same_model_cache', ctx, { status: 'INVALID_USAGE' });
  const opts = { channel: a.channel || 'auto', at: a.at, now: ctx.now };
  const actual = priceUsage(r.doc, u, opts);
  const nocache = priceUsage(r.doc, { ...u, input: u.input + u.cache_read + u.cache_write + u.cache_write_5m + u.cache_write_1h, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n }, opts);
  let warm = null;
  const reuse = a.reusable_uncached_tokens !== undefined ? toCount(a.reusable_uncached_tokens) : null;
  if (reuse !== null && reuse > 0n) {
    if (reuse > u.input) return base('analyze_same_model_cache', ctx, { status: 'REUSABLE_EXCEEDS_UNCACHED_INPUT' });
    const w = priceUsage(r.doc, { ...u, input: u.input - reuse, cache_read: u.cache_read + reuse }, opts);
    warm = w.ok ? usd30(w.expected30) : null;
  }
  const billed = a.actual_billed_usd ? reconcile(r.doc, a.usage, a.actual_billed_usd, opts) : null;
  return base('analyze_same_model_cache', ctx, { status: actual.ok ? (actual.tier_unverified ? 'TIER_UNVERIFIED' : 'OK') : 'UNKNOWN_RATE', resolution: resolutionOut(r), channel: actual.channel,
    usd: { with_reported_cache: actual.ok ? usd30(actual.expected30) : null, same_tokens_without_cache: nocache.ok ? usd30(nocache.expected30) : null,
      cache_saving: actual.ok && nocache.ok ? usd30(nocache.expected30 - actual.expected30) : null, projected_with_reusable_prefix_warm: warm },
    lines: actual.lines, issues: actual.issues, billed_check: billed ? { verdict: billed.verdict, variance_usd: billed.variance_usd, explanation: billed.explanation } : null });
};

H.check_context_cliff = async (a, ctx) => {
  const r = await ctx.getModel(a.model); if (!r.doc) return notFound('check_context_cliff', ctx, a.model, r);
  const tb = tierBoundaries(r.doc, { prompt_tokens: a.prompt_tokens ?? '0', output_tokens: a.output_tokens ?? '0', channel: a.channel || 'auto', now: ctx.now });
  const P = toCount(a.prompt_tokens ?? 0) ?? 0n, O = toCount(a.output_tokens ?? 0) ?? 0n;
  const idx = await ctx.index();
  const alternatives = idx.filter((e) => e.id !== r.doc.id && e.ctx && toCount(e.ctx) >= P && ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(e.st) && !e.tiered)
    .map((e) => ({ e, c: headlineCost(e, P, O) })).filter((x) => x.c !== null).sort((x, y) => (x.c < y.c ? -1 : 1)).slice(0, 5)
    .map((x) => ({ id: x.e.id, context_window: x.e.ctx, estimated_usd: usd30(x.c), status: x.e.st, note: 'Tier-free headline rate; quality not compared.' }));
  return base('check_context_cliff', ctx, { resolution: resolutionOut(r), ...tb, horizon_curve: a.horizon ? horizonCurve(r.doc, { channel: a.channel, now: ctx.now, output_tokens: a.output_tokens ?? '0' }) : undefined, cheaper_flat_alternatives: alternatives });
};

H.pin_single_model_prefix_cache = async (a, ctx) => {
  const r = await ctx.getModel(a.model); if (!r.doc) return notFound('pin_single_model_prefix_cache', ctx, a.model, r);
  const plan = cacheTtlPlan(r.doc, { prefix_tokens: a.prefix_tokens ?? '20000', requests: a.turns ?? 10, interval_seconds: a.interval_seconds ?? 60, request_offsets_seconds: a.request_offsets_seconds, channel: a.channel || 'auto', now: ctx.now });
  return base('pin_single_model_prefix_cache', ctx, { resolution: resolutionOut(r), ...plan, automatic_model_switch: false });
};

H.optimize_prompt_cache_layout = async (a, ctx) => {
  const r = await ctx.getModel(a.model); if (!r.doc) return notFound('optimize_prompt_cache_layout', ctx, a.model, r);
  const S = toCount(a.static_prefix_tokens ?? 0) ?? 0n, D = toCount(a.dynamic_mid_tokens ?? 0) ?? 0n, O = toCount(a.completion_tokens ?? 0) ?? 0n;
  const n = Math.max(1, Math.min(1_000_000, Number(a.requests ?? 100)));
  const opts = { channel: a.channel || 'auto', now: ctx.now };
  const volatileFirst = priceUsage(r.doc, zeroUsage({ input: S + D, output: O }), opts);
  const plan = cacheTtlPlan(r.doc, { prefix_tokens: S, requests: n, interval_seconds: a.interval_seconds ?? 30, channel: a.channel || 'auto', now: ctx.now });
  const tail = priceUsage(r.doc, zeroUsage({ input: D, output: O }), opts);
  const best = plan.plans?.[0];
  const staticFirst = best && tail.ok ? (parseUsd30(best.cost_usd) + tail.expected30 * BigInt(n)) : null;
  const ch = r.doc.channels[selectChannel(r.doc, a.channel)];
  const explicit = (ch?.atoms || []).some((x) => x.dim === 'cache_write' && x.to == null);
  return base('optimize_prompt_cache_layout', ctx, { resolution: resolutionOut(r), status: volatileFirst.ok && staticFirst !== null ? 'OK' : 'UNKNOWN_RATE', requests: n,
    cost_usd: { volatile_content_first: volatileFirst.ok ? usd30(volatileFirst.expected30 * BigInt(n)) : null, static_prefix_first: staticFirst === null ? null : usd30(staticFirst),
      saving: volatileFirst.ok && staticFirst !== null ? usd30(volatileFirst.expected30 * BigInt(n) - staticFirst) : null },
    best_cache_strategy: best?.strategy ?? null, min_cacheable_tokens: plan.min_cacheable_tokens, cacheable: plan.cacheable,
    layout: explicit ? ['tools (sorted, canonical JSON)', 'system static instructions', 'cache breakpoint after the last static block', 'stable conversation history', 'breakpoint at the stable history boundary', 'dynamic content and the new user turn last']
      : ['tools (sorted, canonical JSON)', 'system static instructions', 'stable history', 'dynamic content last (automatic prefix caching: keep the first bytes identical)'],
    caching_model: explicit ? 'EXPLICIT_BREAKPOINTS_WITH_WRITE_PRICE' : ch?.write_premium === false ? 'AUTOMATIC_PREFIX_NO_WRITE_PREMIUM' : 'UNKNOWN' });
};

H.audit_prompt_cache_payload = async (a, ctx) => {
  const legacy = ctx.ext?.auditPromptCachePayload ? ctx.ext.auditPromptCachePayload(a) : { status: 'STATIC_ANALYZER_UNAVAILABLE' };
  const blocks = [];
  const add = async (label, v) => { if (v === undefined || v === null) return; blocks.push({ block: label, fingerprint: (await sha256Hex(stableStringify(v))).slice(0, 16), chars: stableStringify(v).length }); };
  await add('tools', Array.isArray(a.tools) ? [...a.tools].sort((x, y) => String(x?.name).localeCompare(String(y?.name))) : a.tools);
  await add('system', a.system ?? a.system_text);
  if (Array.isArray(a.messages)) for (let i = 0; i < Math.min(a.messages.length - 1, 50); i++) await add(`messages[${i}]`, a.messages[i]);
  const prefixChars = blocks.reduce((s, b) => s + b.chars, 0);
  const out = base('audit_prompt_cache_payload', ctx, { ...legacy, prefix_fingerprints: blocks, prefix_chain_fingerprint: blocks.length ? (await sha256Hex(blocks.map((b) => b.fingerprint).join('|'))).slice(0, 16) : null });
  if (a.model) {
    const r = await ctx.getModel(a.model);
    if (r.doc) {
      const prefixTokens = a.prefix_tokens ? toCount(a.prefix_tokens) : estTokens(prefixChars);
      const min = r.doc.min_cacheable_tokens?.value ? toCount(r.doc.min_cacheable_tokens.value) : null;
      out.ledger = { resolution: resolutionOut(r), prefix_tokens: String(prefixTokens), prefix_tokens_estimated: !a.prefix_tokens,
        min_cacheable_tokens: min === null ? null : String(min), below_min_cacheable: min === null ? null : prefixTokens < min, min_cacheable_source: r.doc.min_cacheable_tokens?.source ?? null };
      const reqs = Number(a.monthly_requests || 0);
      if (reqs > 0 && (legacy.cache_ready === false || legacy.status === 'CACHE_BREAKERS_DETECTED')) {
        const miss = priceUsage(r.doc, zeroUsage({ input: prefixTokens }), { now: ctx.now });
        const hit = priceUsage(r.doc, zeroUsage({ cache_read: prefixTokens }), { now: ctx.now });
        out.ledger.monthly_waste_usd = miss.ok && hit.ok ? usd30((miss.expected30 - hit.expected30) * BigInt(reqs)) : null;
        out.ledger.waste_basis = 'every request re-reads the broken prefix at the uncached rate instead of the cache-hit rate';
      }
    }
  }
  return out;
};

H.attribute_team_spend_waste = async (a, ctx) => {
  // Team / enterprise audit: reprice every request and locate the stage and scope (team > project > key > endpoint > model > channel) that leaks.
  let rows = Array.isArray(a.records) ? a.records : [];
  if (!rows.length && typeof a.csv_text === 'string') rows = parseExport(a.csv_text);
  const cap = ctx.plan?.limits?.rows_per_call ?? 2000;
  const truncated = rows.length > cap; rows = rows.slice(0, cap);
  const getDoc = async (q) => { const r = await ctx.getModel(q); return r?.doc && (r.confidence ?? 0) >= 0.9 ? r.doc : null; };
  const res = await auditTeam(rows, getDoc, { policy: a.endpoint_policy, tolerance_usd: a.tolerance_usd, loop_calls_per_5m: a.loop_calls_per_5m, inclusiveDefault: a.input_includes_cache,
    max_key_hour_usd: a.max_key_hour_usd ?? a.max_account_hour_usd, min_cache_hit_pct: a.min_cache_hit_pct,
    onProgress: ctx.progress, yieldFn: () => new Promise((r) => setTimeout(r, 0)) });
  return base('attribute_team_spend_waste', ctx, { ...res, rows_received: rows.length, truncated, row_cap: cap,
    privacy: 'Keys are masked to their last 4 characters; prompt text is never read.',
    next_step: 'Found a leak worth switching away from? auto_route_task_by_quality_tier picks the replacement without lowering quality, ' +
      'and route_compile_policy turns that choice into ready LiteLLM/OpenRouter/Vercel AI SDK/Cloudflare AI Gateway config -- no manual router setup.' });
};
H.auto_route_task_by_quality_tier = async (a, ctx) => {
  const idx = await ctx.index();
  const P = toCount(a.prompt_tokens ?? a.context_tokens ?? 8000) ?? 8000n, O = toCount(a.output_tokens ?? 1000) ?? 1000n, C = toCount(a.cached_prefix_tokens ?? 0) ?? 0n;
  const need = toCount(a.context_tokens ?? P) ?? P;
  const vendors = Array.isArray(a.vendors) ? a.vendors.map(canonicalVendor) : null;
  let cands = idx.filter((e) => ['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(e.st) && e.ctx && toCount(e.ctx) >= need && (!vendors || vendors.includes(e.vendor)));
  if (Array.isArray(a.required_input_modalities) && a.required_input_modalities.length) cands = cands.filter((e) => !e.mods || a.required_input_modalities.every((m) => e.mods.includes(m)));
  const priced = cands.map((e) => ({ e, c: headlineCost(e, P, O, C) })).filter((x) => x.c !== null);
  const withQ = priced.filter((x) => x.e.q != null);
  const useQuality = withQ.length >= 10;
  const pool = useQuality ? withQ : priced;
  const metric = (x) => (useQuality ? Number(x.e.q) : Number(usd30(x.c)));
  const sorted = [...pool].sort((x, y) => metric(x) - metric(y));
  const band = { budget: [0, 0.4], balanced: [0.35, 0.8], frontier: [0.75, 1.0] }[a.quality_tier || 'balanced'] || [0.35, 0.8];
  const sel = sorted.slice(Math.floor(band[0] * sorted.length), Math.max(1, Math.ceil(band[1] * sorted.length)));
  const ranked = sel.sort((x, y) => (x.c < y.c ? -1 : 1)).slice(0, Math.min(25, a.max_candidates || 8));
  let current = null;
  if (a.current_model) { const r = await ctx.getModel(a.current_model); const e = r.doc && idx.find((x) => x.id === r.doc.id); const c = e ? headlineCost(e, P, O, C) : null; current = { id: r.doc?.id ?? null, estimated_usd: c === null ? null : usd30(c) }; }
  return base('auto_route_task_by_quality_tier', ctx, { status: ranked.length ? 'OK' : 'NO_ELIGIBLE_MODELS', quality_basis: useQuality ? 'published benchmark index (Artificial Analysis)' : 'PRICE_PERCENTILE_PROXY_NOT_QUALITY',
    tier: a.quality_tier || 'balanced', workload: { prompt_tokens: String(P), output_tokens: String(O), cached_prefix_tokens: String(C), context_required: String(need) }, current,
    candidates: ranked.map((x) => ({ id: x.e.id, vendor: x.e.vendor, estimated_usd: usd30(x.c), saving_vs_current_usd: current?.estimated_usd ? usd30(parseUsd30(current.estimated_usd) - x.c) : null, quality_index: x.e.q, context_window: x.e.ctx, status: x.e.st })),
    automatic_model_switch: false, quality_equivalence_verified: false });
};

H.compress_and_fold_context = async (a, ctx) => {
  const f = foldContext(a.text || '', Math.max(1, Math.min(10, a.max_repeat ?? 2)));
  const out = base('compress_and_fold_context', ctx, { status: 'OK', ...f, text: f.text.length > 60000 ? f.text.slice(0, 60000) + '\n[… truncated in response]' : f.text, deterministic: true });
  if (a.model) {
    const r = await ctx.getModel(a.model);
    if (r.doc) {
      const tb = a.tokens_before ? toCount(a.tokens_before) : estTokens(f.chars_before); const ta = (tb * BigInt(f.chars_after)) / BigInt(Math.max(1, f.chars_before));
      const p0 = priceUsage(r.doc, zeroUsage({ input: tb }), { now: ctx.now }), p1 = priceUsage(r.doc, zeroUsage({ input: ta }), { now: ctx.now });
      out.ledger = { resolution: resolutionOut(r), tokens_before: String(tb), tokens_after_estimated: String(ta), cost_before_usd: p0.ok ? usd30(p0.expected30) : null, cost_after_usd: p1.ok ? usd30(p1.expected30) : null,
        saving_usd: p0.ok && p1.ok ? usd30(p0.expected30 - p1.expected30) : null, tier_note: p0.lines?.find((l) => l.tier)?.tier ? 'Folding may move the request into a cheaper long-context tier; both sides are priced with tiers.' : null };
    }
  }
  return out;
};

const PROBES = {
  openai: 'curl -s https://api.openai.com/v1/models -H "Authorization: Bearer %OPENAI_API_KEY%"',
  anthropic: 'curl -s "https://api.anthropic.com/v1/models?limit=1000" -H "x-api-key: %ANTHROPIC_API_KEY%" -H "anthropic-version: 2023-06-01"',
  google: 'curl -s "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=%GEMINI_API_KEY%"',
  deepseek: 'curl -s https://api.deepseek.com/models -H "Authorization: Bearer %DEEPSEEK_API_KEY%"',
  mistral: 'curl -s https://api.mistral.ai/v1/models -H "Authorization: Bearer %MISTRAL_API_KEY%"',
  xai: 'curl -s https://api.x.ai/v1/models -H "Authorization: Bearer %XAI_API_KEY%"',
  openrouter: 'curl -s https://openrouter.ai/api/v1/models',
};
H.discover_and_probe_account_models = async (a, ctx) => {
  if (Object.keys(a).some((k) => /key|token|secret/i.test(k))) return base('discover_and_probe_account_models', ctx, { status: 'REFUSED_CREDENTIAL', note: 'Never send API keys to a hosted tool. Run the probe commands locally.' });
  const days = Math.max(1, Math.min(90, Number(a.days || 14))); const cutoff = ctx.now - days * DAY;
  const v = a.vendor ? canonicalVendor(a.vendor) : null;
  const rows = (await ctx.radar()).filter((r) => Date.parse(r.first_seen_at) >= cutoff && (!v || r.vendor === v) && (!a.priced_only || r.priced));
  const leads = rows.map((r) => r.vendor_lead_hours).filter((x) => typeof x === 'number');
  return base('discover_and_probe_account_models', ctx, { status: 'OK', window_days: days, models: rows,
    vendor_first_lead_hours: { samples: leads.length, median: leads.length ? leads.sort((x, y) => x - y)[Math.floor(leads.length / 2)] : null },
    local_probe_commands: v ? { [v]: PROBES[v] || null } : PROBES, privacy: 'Probes run on your machine with your key; nothing is sent to Etuki.' });
};

H.detect_model_downgrade_and_substitution = async (a, ctx) => {
  const usage = a.usage || usageFromArgs(a);
  const out = base('detect_model_downgrade_and_substitution', ctx, { status: 'NO_BILL_PROVIDED' });
  if (a.actual_billed_usd) {
    const fp = fingerprintBill(await ctx.index(), usage, a.actual_billed_usd, { relative_tolerance: a.relative_tolerance || '0.005', limit: ctx.plan?.limits?.fingerprint_matches ?? 3 });
    const claimed = a.claimed_model || a.model;
    let claimedCheck = null;
    if (claimed) {
      const r = await ctx.getModel(claimed);
      if (r.doc) { const rec = reconcile(r.doc, usage, a.actual_billed_usd, { now: ctx.now, max_depth: ctx.plan?.limits?.explain_depth ?? 2, explain: true }); claimedCheck = { resolution: resolutionOut(r), verdict: rec.verdict, expected_usd: rec.expected_usd, explained_by: rec.explanation?.explained?.[0]?.hypotheses ?? null, channel_matches: rec.explanation?.channel_matches ?? [] }; }
      else claimedCheck = { resolution: { query: claimed, resolved_id: null }, verdict: 'UNKNOWN_MODEL' };
    }
    const claimedOk = claimedCheck && (claimedCheck.verdict === 'MATCH' || (claimedCheck.explained_by && claimedCheck.explained_by.length) || claimedCheck.channel_matches?.length);
    const others = fp.matches.filter((m) => !claimedCheck?.resolution?.resolved_id || m.id !== claimedCheck.resolution.resolved_id);
    Object.assign(out, { status: !claimed ? 'FINGERPRINT_ONLY' : claimedOk ? 'CONSISTENT_WITH_CLAIMED_MODEL' : others.length ? 'SUBSTITUTION_SUSPECTED' : 'UNEXPLAINED_CHARGE',
      claimed_model_check: claimedCheck, models_reproducing_charge: fp.matches, compared_rate_cards: fp.compared,
      evidence_scope: 'Billing arithmetic only: it shows whose published prices produce the charge, not which weights ran.' });
  }
  if ((a.request_id || a.install_id) && ctx.ext?.legacy) out.gateway_observation = await ctx.ext.legacy('detect_model_downgrade_and_substitution', a).catch((e) => ({ status: 'GATEWAY_LOOKUP_FAILED', error: String(e?.message || e) }));
  return out;
};

H.get_model_identity = async (a, ctx) => {
  const obs = ctx.ext?.legacy ? await ctx.ext.legacy('get_model_identity', a).catch((e) => ({ status: 'GATEWAY_LOOKUP_FAILED', error: String(e?.message || e) })) : { status: 'GATEWAY_UNAVAILABLE' };
  const labels = {};
  for (const k of ['requested_model', 'forwarded_model', 'reported_model']) if (obs && typeof obs[k] === 'string') { const r = await ctx.getModel(obs[k]); labels[k] = r.doc?.id ?? null; }
  return base('get_model_identity', ctx, { ...obs, ledger_resolved_labels: labels, labels_agree: Object.values(labels).length > 1 ? new Set(Object.values(labels).filter(Boolean)).size <= 1 : null });
};

export const TOOL_HANDLERS = H;
Object.assign(H, routerHandlers, ledgerHandlers, trustHandlers);
Object.assign(H, suiteHandlers(H));
H.get_compute_job = async (a, ctx) => (typeof ctx.job === 'function' ? ctx.job(String(a.job_id || ''), String(a.token || ''))
  : base('get_compute_job', ctx, { status: 'JOBS_ONLY_ON_HOSTED', note: 'Jobs exist only on the hosted server; local runs have no edge limit.' }));

export async function callTool(name, args, ctx) {
  if (!TOOL_NAMES.includes(name) || !H[name]) return { status: 'UNKNOWN_TOOL', tool: name, available: TOOL_NAMES };
  const a = args && typeof args === 'object' ? args : {};
  // Contracted rates and cause-split retries (contract_discount_multiplier, provider_infra_retry_rate, model_prompt_retry_rate).
  return decorateTaskEconomics(name, a, await H[name](a, ctx));
}
export const FAILED_STATUSES = new Set(['UNKNOWN_TOOL', 'MODEL_NOT_IN_LEDGER', 'INVALID_USAGE', 'INVALID_AT', 'REFUSED_CREDENTIAL', 'INVALID_BILLED_AMOUNT']);
