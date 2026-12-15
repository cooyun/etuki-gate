// Team / enterprise bill audit: reprice every request on the ledger and locate the exact stage and scope where money leaks.
// Stages follow a request's life: model choice -> channel -> prompt assembly (cache) -> cache writes -> context size
// -> output -> retries -> service tier -> invoice. Scope: team > project > key > endpoint > model > channel.
// Exact decimal (30-digit) throughout. Pure: callers pass `getDoc(modelQuery)` returning a ledger model doc or null.
import { priceUsage, normalizeUsage, explainVariance } from './kernel.mjs';
import { parseUsd30, usd30, toCount } from './decimal.mjs';

export const STAGES = [
  { id: 'MODEL_CHOICE', label: 'Model choice', hint: 'Requests used a model the endpoint policy does not allow.' },
  { id: 'CHANNEL', label: 'Billing channel', hint: 'Same weights were bought through a dearer channel than the vendor.' },
  { id: 'PROMPT_CACHE', label: 'Prompt assembly / cache', hint: 'A stable prefix stopped being cache-read, so it was paid at full input price.' },
  { id: 'CACHE_WRITE', label: 'Cache writes', hint: 'Cache writes that were never read back, or 1-hour writes where 5-minute writes suffice.' },
  { id: 'CONTEXT', label: 'Context size', hint: 'Prompts just over a long-context tier boundary pay the higher rate on the whole request.' },
  { id: 'OUTPUT', label: 'Output generation', hint: 'Runaway or truncated outputs far above the endpoint\u2019s normal length.' },
  { id: 'RETRY', label: 'Retries & loops', hint: 'Duplicate requests, billed failures and request bursts.' },
  { id: 'SERVICE_TIER', label: 'Service tier', hint: 'Priority tier, or synchronous calls on endpoints that allow batch.' },
  { id: 'INVOICE', label: 'Invoice vs rate card', hint: 'Billed amount above the published rate after all known modifiers.' },
];
export const LEVELS = ['team', 'project', 'key', 'endpoint', 'model', 'channel'];
const S30 = 10n ** 30n, M = 1000000n;
const ZU = { input: 0n, cache_read: 0n, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, output: 0n, storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n };
const usd = (n) => (n === null || n === undefined ? null : usd30(n));
const pick = (o, ...ks) => { for (const k of ks) { const v = o?.[k]; if (v !== undefined && v !== null && v !== '') return v; } return undefined; };
const tsOf = (v) => { if (v === undefined) return null; const n = Number(v); const ms = Number.isFinite(n) && String(v).match(/^\d{9,13}$/) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(v)); return Number.isFinite(ms) ? ms : null; };
const mask = (k) => { const s = String(k ?? ''); if (!s) return '(none)'; return /^(sk|pk|rk|key|org|proj)[-_]/i.test(s) || s.length > 24 ? `\u2026${s.slice(-4)}` : s.slice(0, 64); };
const label = (v, d = '(none)') => (v === undefined || v === null || v === '' ? d : String(v).slice(0, 80));
const median = (xs) => { if (!xs.length) return 0n; const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); return s[Math.floor(s.length / 2)]; };
const pctOf = (a, b) => (b > 0n ? Number((a * 10000n) / b) / 100 : 0);
const hourKey = (ms) => new Date(Math.floor(ms / 3600e3) * 3600e3).toISOString().slice(0, 13) + ':00Z';

/** Parse CSV (quoted fields) or JSONL text into objects. */
export function parseExport(text) {
  const s = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!s) return [];
  if (s[0] === '[') { try { const j = JSON.parse(s); return Array.isArray(j) ? j : []; } catch { return []; } }
  if (s[0] === '{') return s.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const rows = []; let field = '', row = [], q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(field); field = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; } else field += c;
  }
  row.push(field); rows.push(row);
  const head = rows.shift().map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.filter((r) => r.some((x) => x !== '')).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]?.trim() ?? ''])));
}

/** One export row -> canonical request. Never keeps prompt text or full keys. */
export function canonicalRow(r, i, { inclusiveDefault } = {}) {
  const model = label(pick(r, 'model', 'model_id', 'model_name', 'snapshot_id'), '');
  const vendor = model.split('/')[0];
  let usage = r.usage && typeof r.usage === 'object' ? r.usage : null;
  if (!usage) {
    const inp = pick(r, 'input_tokens', 'prompt_tokens', 'n_context_tokens_total', 'input'), out = pick(r, 'output_tokens', 'completion_tokens', 'n_generated_tokens_total', 'output');
    const cr = pick(r, 'cache_read_tokens', 'cached_tokens', 'input_cached_tokens', 'cache_read_input_tokens') ?? 0, cw = pick(r, 'cache_write_tokens', 'cache_creation_input_tokens') ?? 0;
    const w1h = pick(r, 'cache_write_1h_tokens'), w5 = pick(r, 'cache_write_5m_tokens');
    const flag = pick(r, 'input_includes_cache');
    const inclusive = flag !== undefined ? /^(1|true|yes)$/i.test(String(flag)) : pick(r, 'prompt_tokens') !== undefined ? true : inclusiveDefault ?? !/anthropic|claude/i.test(vendor + model);
    const I = toCount(inp), O = toCount(out), CR = toCount(cr), CW = toCount(cw);
    if (I !== null && O !== null && CR !== null && CW !== null) {
      const uncached = inclusive ? I - CR - CW : I;
      if (uncached >= 0n) usage = { input_tokens: String(uncached), output_tokens: String(O), cache_read_input_tokens: String(CR), cache_creation_input_tokens: String(CW),
        ...(w1h !== undefined || w5 !== undefined ? { cache_creation: { ephemeral_5m_input_tokens: String(w5 ?? 0), ephemeral_1h_input_tokens: String(w1h ?? 0) } } : {}) };
    }
  }
  const n = usage ? normalizeUsage(usage) : { ok: false };
  const billed = pick(r, 'billed_usd', 'cost_usd', 'cost', 'amount_usd', 'actual_billed_usd', 'costUSD');
  const status = Number(pick(r, 'status', 'http_status', 'status_code'));
  return {
    row: i + 1, at: tsOf(pick(r, 'timestamp', 'time', 'created_at', 'start_time', 'date')), model, raw_usage: usage, usage: n.ok ? n : null,
    billed30: billed === undefined ? null : parseUsd30(billed, true),
    scope: { team: label(pick(r, 'team', 'org', 'organization', 'workspace', 'department')), project: label(pick(r, 'project', 'project_id', 'app', 'application')),
      key: mask(pick(r, 'api_key', 'key', 'key_id', 'api_key_id', 'account', 'account_id', 'user')), endpoint: label(pick(r, 'endpoint', 'agent', 'route', 'feature', 'workflow', 'tag')),
      model: model || '(unknown)', channel: label(pick(r, 'channel', 'provider', 'billing_channel'), 'vendor') },
    channel: pick(r, 'channel', 'provider', 'billing_channel') ?? null, request_id: pick(r, 'request_id', 'id', 'generation_id') ?? null,
    prefix: pick(r, 'prefix_fingerprint', 'prefix_hash', 'system_prompt_hash') ?? null, commit: pick(r, 'commit', 'git_sha', 'deploy', 'release') ?? null,
    finish: String(pick(r, 'finish_reason', 'stop_reason') ?? '').toLowerCase(), http: Number.isFinite(status) ? status : null,
    tier: String(pick(r, 'service_tier', 'tier') ?? '').toLowerCase(), batch: /^(1|true|yes)$/i.test(String(pick(r, 'batch', 'is_batch') ?? '')),
    batchable: /^(1|true|yes)$/i.test(String(pick(r, 'batchable', 'async', 'background') ?? '')), max_tokens: toCount(pick(r, 'max_tokens', 'max_output_tokens') ?? '') ?? null,
  };
}

const chanOf = (doc, ch) => {
  if (!doc) return null;
  const keys = Object.keys(doc.channels || {});
  if (ch) { const c = String(ch).toLowerCase(); const hit = keys.find((k) => k === c || k.endsWith(':' + c) || k.replace(/^[a-z]+:/, '') === c || (c === 'vendor' && k === `vendor:${doc.vendor}`)); if (hit) return hit; }
  return keys.includes(`vendor:${doc.vendor}`) ? `vendor:${doc.vendor}` : keys[0] || null;
};
const cost = (doc, ch, u, o = {}) => { const p = priceUsage(doc, u, { channel: ch, ...o }); return p.ok && !p.tier_unverified ? p.expected30 : null; };
const U = (o) => ({ ...ZU, ...o });

/**
 * rows: raw export rows. getDoc: async (model) => doc|null. Options:
 *  policy: { endpoint: [allowed model ids] }, tolerance_usd (per request, default 0.000001), loop_calls_per_5m (default 30),
 *  onProgress: ({phase, done, total, partial}) => void, chunk (default 400), yieldFn (async between chunks).
 */
export async function auditTeam(rows, getDoc, opts = {}) {
  const tol = parseUsd30(opts.tolerance_usd ?? '0.000001', false) ?? 1n * 10n ** 24n;
  const loopN = Number(opts.loop_calls_per_5m ?? 30), chunk = Math.max(50, Number(opts.chunk ?? 400));
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const yieldFn = opts.yieldFn || (async () => {});
  const recs = rows.map((r, i) => canonicalRow(r, i, opts));
  const total = recs.length;
  progress({ phase: 'parsed', done: 0, total });

  // Resolve every distinct model once.
  const docs = new Map(); const models = [...new Set(recs.map((r) => r.model).filter(Boolean))];
  for (let i = 0; i < models.length; i++) { docs.set(models[i], await getDoc(models[i]).catch(() => null)); if (i % 10 === 9) progress({ phase: 'resolving_models', done: i + 1, total: models.length }); }

  const findings = []; const add = (f) => findings.push(f);
  let billed = 0n, expected = 0n, billedRows = 0, priced = 0; const unpriced = new Map(); const seen = new Set(); const hours = new Map();
  const groups = new Map(); // key|endpoint|model -> rows for cache / output / loop analysis
  for (let s = 0; s < recs.length; s += chunk) {
    for (const r of recs.slice(s, s + chunk)) {
      const doc = docs.get(r.model) || null;
      r.doc = doc; r.ch = chanOf(doc, r.channel);
      if (r.ch) r.scope.channel = r.ch;
      if (!doc || !r.usage) { unpriced.set(r.model || '(missing model)', (unpriced.get(r.model || '(missing model)') || 0) + 1); continue; }
      r.exp30 = cost(doc, r.ch, r.raw_usage, r.at ? { at: new Date(r.at).toISOString() } : {}) ?? cost(doc, r.ch, r.raw_usage);
      if (r.exp30 === null) { unpriced.set(r.model, (unpriced.get(r.model) || 0) + 1); continue; }
      priced++; expected += r.exp30;
      if (r.billed30 !== null) { billed += r.billed30; billedRows++; }
      if (r.at) { const h = hourKey(r.at); const b = hours.get(h) || { billed: 0n, expected: 0n, waste: 0n, requests: 0 }; b.expected += r.exp30; b.billed += r.billed30 ?? r.exp30; b.requests++; hours.set(h, b); }
      const g = `${r.scope.key}|${r.scope.endpoint}|${doc.id}`; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r);
      const finding = (stage, code, waste, extra) => { if (waste > 0n) add({ stage, code, row: r, waste30: waste, ...extra }); };

      // MODEL_CHOICE: endpoint policy
      const allow = opts.policy?.[r.scope.endpoint];
      if (Array.isArray(allow) && allow.length && !allow.includes(doc.id) && !allow.includes(r.model)) finding('MODEL_CHOICE', 'MODEL_NOT_IN_ENDPOINT_POLICY', r.exp30, { detail: { allowed: allow } });
      // CHANNEL: same weights cheaper at the vendor
      const vch = `vendor:${doc.vendor}`;
      if (r.ch && r.ch !== vch && doc.channels?.[vch]) { const v = cost(doc, vch, r.raw_usage); if (v !== null && v < r.exp30) finding('CHANNEL', 'DEARER_THAN_VENDOR_SAME_WEIGHTS', r.exp30 - v, { detail: { vendor_cost_usd: usd(v), channel_cost_usd: usd(r.exp30) } }); }
      // CONTEXT: just over a tier boundary
      const P = r.usage.input + r.usage.cache_read + r.usage.cache_write + r.usage.cache_write_5m + r.usage.cache_write_1h;
      const ths = [...new Set((doc.channels?.[r.ch]?.atoms || []).filter((a) => a.to == null && a.tier?.gt).map((a) => String(a.tier.gt)))].map(BigInt).filter((t) => t < P && P - t <= t / 5n);
      if (ths.length) { const T = ths.sort((a, b) => (a > b ? -1 : 1))[0]; const at = cost(doc, r.ch, U({ input: T, output: r.usage.output })); const now = cost(doc, r.ch, U({ input: P, output: r.usage.output }));
        if (at !== null && now !== null) finding('CONTEXT', 'JUST_OVER_LONG_CONTEXT_TIER', now - at, { detail: { prompt_tokens: String(P), tier_threshold_tokens: String(T), tokens_to_trim: String(P - T) } }); }
      // CACHE_WRITE: 1h writes are priced, flagged later with gap analysis
      // SERVICE_TIER
      if (/priority|scale/.test(r.tier)) { const std = cost(doc, r.ch, r.raw_usage, { svc: 'standard' }); const pr = cost(doc, r.ch, r.raw_usage, { svc: 'priority' }); if (std !== null && pr !== null && pr > std) finding('SERVICE_TIER', 'PRIORITY_TIER', pr - std, {}); }
      if (r.batchable && !r.batch) { const b = cost(doc, r.ch, r.raw_usage, { batch: true }); if (b !== null && b < r.exp30) finding('SERVICE_TIER', 'BATCHABLE_SENT_SYNC', r.exp30 - b, {}); }
      // RETRY: billed failures and exact duplicates
      if (r.http !== null && r.http >= 400 && (r.billed30 ?? r.exp30) > 0n) finding('RETRY', 'BILLED_FAILED_REQUEST', r.billed30 ?? r.exp30, { detail: { http_status: r.http } });
      const dk = r.request_id ? `id:${r.request_id}` : null;
      if (dk) { if (seen.has(dk)) { finding('RETRY', 'DUPLICATE_REQUEST_ID', r.billed30 ?? r.exp30, {}); } seen.add(dk); }
      // INVOICE: billed above rate card after modifiers
      if (r.billed30 !== null && r.billed30 - r.exp30 > tol) {
        let why = null; try { why = explainVariance(doc, r.raw_usage, r.billed30, { channel: r.ch }); } catch {}
        const hyp = why?.explained?.[0]?.hypotheses || [];
        // The extra charge is located at the stage whose modifier reproduces it exactly; otherwise it is an invoice discrepancy.
        const stage = hyp.some((h) => /CACHE_TTL|CACHE_READ_NOT|CACHED_TOKENS|WRITE/.test(h)) ? 'CACHE_WRITE' : hyp.some((h) => /SERVICE_TIER|BATCH/.test(h)) ? 'SERVICE_TIER'
          : hyp.some((h) => /GEO|CHANNEL|MARKUP/.test(h)) ? 'CHANNEL' : hyp.some((h) => /TIER/.test(h)) ? 'CONTEXT' : 'INVOICE';
        finding(stage, stage === 'INVOICE' ? 'BILLED_ABOVE_RATE_CARD' : hyp.join('+'), r.billed30 - r.exp30,
          { detail: { billed_usd: usd(r.billed30), ledger_usd: usd(r.exp30), reproduced_by: hyp.length ? hyp : null, markup_vs_vendor: why?.markup_vs_vendor ?? null } });
      }
    }
    const by = {}; for (const f of findings) by[f.stage] = (by[f.stage] || 0n) + f.waste30;
    progress({ phase: 'pricing', done: Math.min(total, s + chunk), total, partial: { priced, billed_usd: billedRows ? usd(billed) : null, ledger_usd: usd(expected), findings: findings.length,
      by_stage: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, usd(v)])), recoverable_usd: usd(Object.values(by).reduce((x, y) => x + y, 0n)) } });
    await yieldFn();
  }

  // Group analysis: cache prefix collapse, cache writes never read, runaway output, bursts.
  let gi = 0;
  for (const [, list] of groups) {
    list.sort((a, b) => (a.at ?? a.row) - (b.at ?? b.row));
    const doc = list[0].doc, ch = list[0].ch;
    const uOf = (r, o = {}) => U({ input: r.usage.input, cache_read: r.usage.cache_read, cache_write: r.usage.cache_write, cache_write_5m: r.usage.cache_write_5m, cache_write_1h: r.usage.cache_write_1h, output: r.usage.output, ...o });
    const diff = (r, o) => { const c = cost(doc, ch, uOf(r, o)); return c === null ? null : r.exp30 - c; }; // exact, tier-aware saving of a counterfactual
    // PROMPT_CACHE: typical cached prefix in healthy rows; later rows that paid it as input
    const healthy = list.filter((r) => r.usage.cache_read > 0n);
    if (healthy.length >= 3) {
      const prefix = median(healthy.map((r) => r.usage.cache_read));
      let prevFp = null, prevCommit = null, lastHealthy = null;
      for (const r of list) {
        if (r.usage.cache_read > 0n) { lastHealthy = r; prevFp = r.prefix ?? prevFp; prevCommit = r.commit ?? prevCommit; continue; }
        if (!lastHealthy || r.usage.input < prefix) continue;
        const lost = diff(r, { input: r.usage.input - prefix, cache_read: r.usage.cache_read + prefix });
        if (lost === null || lost <= 0n) continue;
        const trigger = r.prefix && prevFp && r.prefix !== prevFp ? { prefix_fingerprint_before: prevFp, prefix_fingerprint_after: r.prefix } : {};
        if (r.commit && prevCommit && r.commit !== prevCommit) Object.assign(trigger, { commit_before: prevCommit, commit_after: r.commit });
        add({ stage: 'PROMPT_CACHE', code: 'CACHE_PREFIX_NOT_READ', row: r, waste30: lost, detail: { expected_cached_prefix_tokens: String(prefix), ...trigger } });
      }
    }
    // CACHE_WRITE: writes never read before the next write; 1h writes with short gaps
    for (let i = 0; i < list.length; i++) {
      const r = list[i], wt = r.usage.cache_write + r.usage.cache_write_5m + r.usage.cache_write_1h; if (wt === 0n) continue;
      const next = list[i + 1];
      const read = next && next.usage.cache_read > 0n && (r.at === null || next.at === null || next.at - r.at <= (r.usage.cache_write_1h > 0n ? 3600e3 : 300e3));
      const asInput = diff(r, { input: r.usage.input + wt, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n });
      if (!read && asInput !== null && asInput > 0n) add({ stage: 'CACHE_WRITE', code: 'CACHE_WRITE_NEVER_READ', row: r, waste30: asInput, detail: { written_tokens: String(wt) } });
      else if (read && r.usage.cache_write_1h > 0n && r.at !== null && next.at !== null && next.at - r.at <= 300e3) {
        const as5 = diff(r, { cache_write_5m: r.usage.cache_write_5m + r.usage.cache_write_1h, cache_write_1h: 0n });
        if (as5 !== null && as5 > 0n) add({ stage: 'CACHE_WRITE', code: 'ONE_HOUR_TTL_NOT_NEEDED', row: r, waste30: as5, detail: { gap_seconds: Math.round((next.at - r.at) / 1000) } });
      }
    }
    // OUTPUT: runaway vs endpoint median
    const outs = list.map((r) => r.usage.output), med = median(outs);
    if (list.length >= 5 && med > 0n) for (const r of list) {
      const capHit = r.finish === 'length' || r.finish === 'max_tokens' || (r.max_tokens !== null && r.usage.output >= r.max_tokens);
      const extra = r.usage.output > med * 4n && (capHit || r.usage.output > med * 8n) ? diff(r, { output: med }) : null;
      if (extra !== null && extra > 0n) add({ stage: 'OUTPUT', code: capHit ? 'OUTPUT_HIT_MAX_TOKENS' : 'RUNAWAY_OUTPUT', row: r, waste30: extra, detail: { output_tokens: String(r.usage.output), endpoint_median_output_tokens: String(med) } });
    }
    // RETRY: bursts above loop threshold in 5 minutes
    const timed = list.filter((r) => r.at !== null); let a = 0;
    for (let b = 0; b < timed.length; b++) { while (timed[b].at - timed[a].at > 300e3) a++; if (b - a + 1 > loopN) add({ stage: 'RETRY', code: 'REQUEST_BURST_LOOP', row: timed[b], waste30: timed[b].exp30, detail: { calls_in_5_minutes: b - a + 1, threshold: loopN } }); }
    if (++gi % 50 === 0) { progress({ phase: 'analysing_groups', done: gi, total: groups.size }); await yieldFn(); }
  }
  for (const f of findings) if (f.row.at) { const h = hours.get(hourKey(f.row.at)); if (h) h.waste += f.waste30; }
  const alerts = buildAlerts(recs, findings, opts);
  progress({ phase: 'locating', done: total, total, partial: { alerts: alerts.length } });
  return { ...summarise({ recs, findings, billed, billedRows, expected, priced, unpriced, hours, total }), alerts,
    alert_thresholds: { max_key_hour_usd: opts.max_key_hour_usd ?? opts.max_account_hour_usd ?? null, min_cache_hit_pct: opts.min_cache_hit_pct ?? null, loop_calls_per_5m: loopN } };
}

/**
 * Real-time alerts for teams. Thresholds are optional:
 *  max_key_hour_usd (spend per key per clock hour), min_cache_hit_pct (cache-read share of prompts >= 4096 tokens, per key),
 *  loop_calls_per_5m (REQUEST_BURST_LOOP findings). Spend uses the billed amount when present, otherwise the ledger price.
 */
export function buildAlerts(recs, findings, opts = {}) {
  const out = [];
  const maxH = opts.max_key_hour_usd ?? opts.max_account_hour_usd;
  const cap = maxH === undefined || maxH === null || maxH === '' ? null : parseUsd30(String(maxH), false);
  if (cap !== null) {
    const byKH = new Map();
    for (const r of recs) { if (r.at === null || (r.exp30 ?? null) === null && r.billed30 === null) continue;
      const k = `${r.scope.key}\u0000${hourKey(r.at)}`; const e = byKH.get(k) || { key: r.scope.key, team: r.scope.team, hour: hourKey(r.at), v: 0n, n: 0 };
      e.v += r.billed30 ?? r.exp30; e.n++; byKH.set(k, e); }
    for (const e of byKH.values()) if (e.v > cap) out.push({ type: 'KEY_HOURLY_BUDGET_BREACH', severity: e.v > cap * 2n ? 'CRITICAL' : 'WARN',
      scope: { team: e.team, key: e.key }, at: e.hour, value_usd: usd(e.v), threshold_usd: usd(cap), requests: e.n });
  }
  const minHit = Number(opts.min_cache_hit_pct);
  if (Number.isFinite(minHit) && minHit > 0) {
    const byK = new Map();
    for (const r of recs) { if (!r.usage) continue; const P = r.usage.input + r.usage.cache_read + r.usage.cache_write + r.usage.cache_write_5m + r.usage.cache_write_1h;
      if (P < 4096n) continue; const e = byK.get(r.scope.key) || { team: r.scope.team, read: 0n, prompt: 0n, n: 0, last: null };
      e.read += r.usage.cache_read; e.prompt += P; e.n++; e.last = Math.max(e.last ?? 0, r.at ?? 0) || null; byK.set(r.scope.key, e); }
    for (const [key, e] of byK) { const hit = e.prompt ? Number((e.read * 10000n) / e.prompt) / 100 : 0;
      if (e.n >= 3 && hit < minHit) out.push({ type: 'CACHE_HIT_BELOW_MIN', severity: hit < minHit / 2 ? 'CRITICAL' : 'WARN', scope: { team: e.team, key },
        at: e.last ? new Date(e.last).toISOString() : null, value_pct: hit, threshold_pct: minHit, requests: e.n }); }
  }
  const loops = new Map();
  for (const f of findings) if (f.code === 'REQUEST_BURST_LOOP') { const k = `${f.row.scope.key}\u0000${f.row.scope.endpoint}`;
    const e = loops.get(k) || { scope: { team: f.row.scope.team, key: f.row.scope.key, endpoint: f.row.scope.endpoint, model: f.row.scope.model }, max: 0, at: null, w: 0n };
    e.max = Math.max(e.max, f.detail?.calls_in_5_minutes ?? 0); e.at = f.row.at ? new Date(f.row.at).toISOString() : e.at; e.w += f.waste30; loops.set(k, e); }
  for (const e of loops.values()) out.push({ type: 'AGENT_LOOP', severity: 'CRITICAL', scope: e.scope, at: e.at, value_calls_per_5m: e.max, threshold: Number(opts.loop_calls_per_5m ?? 30), extra_usd: usd(e.w) });
  const rank = { CRITICAL: 0, WARN: 1 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || String(b.at).localeCompare(String(a.at))).slice(0, 200);
}

function summarise({ recs, findings, billed, billedRows, expected, priced, unpriced, hours, total }) {
  const waste = findings.reduce((s, f) => s + f.waste30, 0n);
  const base = billedRows ? billed : expected;
  // Pipeline
  const pipeline = STAGES.map((s) => { const fs = findings.filter((f) => f.stage === s.id); const w = fs.reduce((x, f) => x + f.waste30, 0n);
    return { stage: s.id, label: s.label, hint: s.hint, waste_usd: usd(w), waste_share_pct: pctOf(w, waste), rows: new Set(fs.map((f) => f.row.row)).size, findings: fs.length,
      severity: w === 0n ? 'none' : pctOf(w, base) >= 5 ? 'high' : pctOf(w, base) >= 1 ? 'medium' : 'low', _w: w }; });
  // Scope tree
  const tree = { name: 'all', level: 'root', waste30: 0n, by: {}, children: new Map(), rows: 0 };
  for (const f of findings) {
    let n = tree; n.waste30 += f.waste30; n.by[f.stage] = (n.by[f.stage] || 0n) + f.waste30;
    for (const lv of LEVELS) { const k = f.row.scope[lv]; if (!n.children.has(k)) n.children.set(k, { name: k, level: lv, waste30: 0n, by: {}, children: new Map() }); n = n.children.get(k); n.waste30 += f.waste30; n.by[f.stage] = (n.by[f.stage] || 0n) + f.waste30; }
  }
  // Pinpoint per stage: descend while one child holds >= 60% of that stage's waste
  const pinpoints = pipeline.filter((p) => p._w > 0n).sort((a, b) => (b._w > a._w ? 1 : -1)).map((p) => {
    let n = tree; const path = [];
    while (n.children.size) {
      const kids = [...n.children.values()].filter((c) => c.by[p.stage]).sort((a, b) => (b.by[p.stage] > a.by[p.stage] ? 1 : -1));
      if (!kids.length || kids[0].by[p.stage] * 10n < n.by[p.stage] * 6n) break;
      n = kids[0]; path.push({ level: n.level, name: n.name, share_pct: pctOf(n.by[p.stage], p._w) });
    }
    const fs = findings.filter((f) => f.stage === p.stage && path.every((s) => f.row.scope[s.level] === s.name));
    const times = fs.map((f) => f.row.at).filter((x) => x !== null).sort((a, b) => a - b);
    const codes = {}; for (const f of fs) codes[f.code] = (codes[f.code] || 0n) + f.waste30;
    const topCode = Object.entries(codes).sort((a, b) => (b[1] > a[1] ? 1 : -1))[0];
    const trig = fs.find((f) => f.detail?.commit_after || f.detail?.prefix_fingerprint_after)?.detail || null;
    return { stage: p.stage, label: p.label, waste_usd: usd(p._w), located_at: path, located_share_pct: path.length ? path[path.length - 1].share_pct : 100,
      cause: topCode ? topCode[0] : null, first_seen: times.length ? new Date(times[0]).toISOString() : null, last_seen: times.length ? new Date(times[times.length - 1]).toISOString() : null,
      requests: new Set(fs.map((f) => f.row.row)).size, trigger: trig && { commit_before: trig.commit_before ?? null, commit_after: trig.commit_after ?? null, prefix_before: trig.prefix_fingerprint_before ?? null, prefix_after: trig.prefix_fingerprint_after ?? null },
      fix: FIX[topCode?.[0]] || FIX_STAGE[p.stage] || null, evidence_rows: fs.slice(0, 8).map((f) => f.row.row) };
  });
  const toJson = (n, depth = 0) => ({ name: n.name, level: n.level, waste_usd: usd(n.waste30), by_stage: Object.fromEntries(Object.entries(n.by).map(([k, v]) => [k, usd(v)])),
    children: depth >= LEVELS.length ? [] : [...n.children.values()].sort((a, b) => (b.waste30 > a.waste30 ? 1 : -1)).slice(0, 25).map((c) => toJson(c, depth + 1)) });
  const top = [...findings].sort((a, b) => (b.waste30 > a.waste30 ? 1 : -1)).slice(0, 200).map((f) => ({ stage: f.stage, code: f.code, row: f.row.row,
    at: f.row.at ? new Date(f.row.at).toISOString() : null, scope: f.row.scope, waste_usd: usd(f.waste30), detail: f.detail || null }));
  const times = recs.map((r) => r.at).filter((x) => x !== null).sort((a, b) => a - b);
  const headline = pinpoints[0] ? `${pinpoints[0].label}: ${'$' + pinpoints[0].waste_usd} at ${pinpoints[0].located_at.map((s) => s.name).join(' \u203a ') || 'all scopes'}` : 'No leak found';
  return {
    status: priced ? 'OK' : 'NOTHING_PRICED', headline,
    summary: { requests: total, priced, unpriced: total - priced, billed_usd: billedRows ? usd(billed) : null, ledger_usd: usd(expected), recoverable_usd: usd(waste),
      recoverable_pct: pctOf(waste, base), period: times.length ? { from: new Date(times[0]).toISOString(), to: new Date(times[times.length - 1]).toISOString() } : null },
    pipeline: pipeline.map(({ _w, ...p }) => p), pinpoints, tree: toJson(tree), findings: top,
    timeline: [...hours.entries()].sort().map(([hour, b]) => ({ hour, requests: b.requests, billed_usd: usd(b.billed), ledger_usd: usd(b.expected), recoverable_usd: usd(b.waste) })),
    unpriced_models: [...unpriced.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([model, rows]) => ({ model, rows })),
  };
}

const FIX_STAGE = { CACHE_WRITE: 'The invoice reproduces only with a different cache TTL or cache pricing: check the TTL your client sends and the cache counters the vendor reports.',
  SERVICE_TIER: 'The invoice reproduces only with a different service tier or batch flag: check which tier the requests were sent with.',
  CHANNEL: 'The invoice reproduces only with a regional or reseller price: check the endpoint region and the channel you are billed through.',
  CONTEXT: 'The invoice reproduces only with the long-context rate: check whether prompts crossed the tier boundary.' };
const FIX = {
  MODEL_NOT_IN_ENDPOINT_POLICY: 'Pin the endpoint to its approved models (route_compile_policy) and reject other model ids at the gateway.',
  DEARER_THAN_VENDOR_SAME_WEIGHTS: 'Buy the same model directly from the vendor or a cheaper allowed channel (route_same_weights_failover gives the order).',
  CACHE_PREFIX_NOT_READ: 'Restore a byte-identical prefix: move timestamps, ids and per-user data after the cache breakpoint; diff the prompt at the commit shown (audit_prompt_cache_payload).',
  CACHE_WRITE_NEVER_READ: 'Stop writing cache for one-off calls, or keep follow-up calls inside the TTL.',
  ONE_HOUR_TTL_NOT_NEEDED: 'Use 5-minute cache writes: the follow-up call arrives within 5 minutes.',
  JUST_OVER_LONG_CONTEXT_TIER: 'Trim the prompt below the tier boundary or split the call (route_context_split_vs_switch).',
  OUTPUT_HIT_MAX_TOKENS: 'Lower max_tokens for this endpoint (route_output_budget_guard) and add a stop condition; truncated answers are often retried.',
  RUNAWAY_OUTPUT: 'Cap max_tokens and ask for structured, bounded output on this endpoint.',
  BILLED_FAILED_REQUEST: 'Fail fast on errors before the model call completes and check the client\u2019s retry policy.',
  DUPLICATE_REQUEST_ID: 'Deduplicate retries with an idempotency key in the gateway.',
  REQUEST_BURST_LOOP: 'Add a per-key circuit breaker: the agent loops on the same step.',
  PRIORITY_TIER: 'Send only latency-critical traffic with the priority tier.',
  BATCHABLE_SENT_SYNC: 'Send this endpoint\u2019s traffic through the vendor batch API (route_deadline_tiering).',
  BILLED_ABOVE_RATE_CARD: 'Raise a billing dispute with the ledger evidence (reconcile_usage_receipt per request); the charge exceeds the published rate.',
};
