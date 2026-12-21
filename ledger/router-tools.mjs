// Router tools: definitions + handlers. Every tool works only on the models the caller's agent supports.
import { toCount } from './decimal.mjs';
import { normalizeUsage } from './kernel.mjs';
import * as R from './router.mjs';
import { TASK_ECON_PROPS } from './task-economics.mjs';

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tok = { type: ['integer', 'string'] };
const supported = { type: 'array', items: { type: 'string' }, maxItems: 30, description: 'The models your agent can actually call, in any id format (vendor API ids, Bedrock/Vertex/Azure ids, OpenRouter ids, display names). Only these are ever chosen.' };
const workload = {
  prompt_tokens: { ...tok, description: 'Total prompt tokens per request, including any cached prefix.' }, cached_prefix_tokens: { ...tok, description: 'Stable prefix reused across requests.' },
  output_tokens: tok, requests: { ...tok, description: 'Requests in the run (or per day for fleet/replay estimates).' },
  deadline_hours: { type: 'number', description: 'How long results may take. Batch is used only when this is at least batch_window_hours.' },
  batch_window_hours: { type: 'number', default: 24 }, latency_tolerant: { type: 'boolean', description: 'Allow flex/economy service tiers.' },
  geo: { type: 'string', description: 'Data-residency requirement, e.g. us or eu. Default global.' },
};
const quality = {
  current_model: { type: 'string', description: 'The model the agent uses today: the quality baseline.' },
  quality_scores: { type: 'object', additionalProperties: { type: 'number' }, description: 'Your own eval scores per model (any id). Preferred over published benchmarks.' },
  quality_floor: { type: 'number', default: 1, description: 'A different model is allowed only if its score is at least floor x baseline. 1 = never lower.' },
  channels: { type: 'array', items: { type: 'string' }, description: 'Channels you can call: vendor (default), cloud:aws-bedrock, gcp-vertex, azure, openrouter, * …' },
};
const def = (name, title, description, properties, required = []) => ({ name, title, description, annotations: { title, ...ro },
  inputSchema: { type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) } });

export const AUTO_ROUTE_DEF = def('auto_route_task_by_quality_tier', 'Route a task to the cheapest of your agent\u2019s models without lowering quality',
  'WHEN TO USE: Before sending a request (or configuring an agent), pick the model, channel and service tier among the models your agent supports. Same-weights savings first (cheaper channel you can use, batch/flex within the deadline, warm cache); a different model only when your eval scores or the ledger\u2019s published benchmark show it is at least quality_floor x the current model. OUTPUT: decision, exact cost before/after, levers, quality guarantee and every excluded model with the reason.',
  { supported_models: supported, ...quality, ...workload, task_instruction: { type: 'string' }, quality_tier: { type: 'string', enum: ['budget', 'balanced', 'frontier'], description: 'Kept for compatibility. quality_floor decides.' },
    vendors: { type: 'array', items: { type: 'string' }, description: 'Deprecated: use supported_models.' }, context_tokens: tok, required_input_modalities: { type: 'array', items: { type: 'string' } }, max_candidates: { type: 'integer' },
    ...TASK_ECON_PROPS });

export const ROUTER_TOOL_DEFS = [
  def('route_same_weights_failover', 'Same-weights failover chain across your channels',
    'WHEN TO USE: Build an outage/rate-limit failover for ONE model using only the channels you can call (vendor, Bedrock, Vertex, Azure, routers), ordered by exact cost for your workload. Output quality cannot change: every step runs the same weights.',
    { model: { type: 'string' }, channels: quality.channels, ...workload }, ['model']),
  def('route_switch_penalty', 'Mid-session switch penalty (cache-aware)',
    'WHEN TO USE: Decide whether moving a running session from one model to another pays off once the warm prompt cache is lost. Returns per-turn costs and the number of remaining turns needed to break even.',
    { from_model: { type: 'string' }, to_model: { type: 'string' }, prefix_tokens: tok, new_tokens_per_turn: tok, output_tokens: tok, turns: { type: 'integer', default: 20 },
      timeout_rate_from: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'Share of requests to the current (from) model that time out and must be retried at its own cost before one succeeds, e.g. 0.05 for 5%. Raises its effective per-turn cost and can shorten (or remove) the break-even.' },
      timeout_rate_to: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'Same, for the candidate (to) model after switching.' }, channels: quality.channels }, ['from_model', 'to_model', 'prefix_tokens']),
  def('route_cascade_breakeven', 'Cheap-first cascade break-even',
    'WHEN TO USE: Evaluate "try the cheaper supported model, escalate to the strong one if your check rejects it". Returns the acceptance rate needed to save money and, given your measured rate, the exact expected saving.',
    { cheap_model: { type: 'string' }, strong_model: { type: 'string' }, acceptance_rate: { type: 'number' }, check_tokens: { ...tok, description: 'Extra tokens if the cheap model also verifies its answer; 0 for tests/rules.' },
      timeout_rate_cheap: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'Share of cheap-model attempts that time out: that attempt\u2019s cost is wasted and the request still falls back to the strong model. Raises the acceptance rate needed to break even and the expected cost per request.' },
      channels: quality.channels, ...workload }, ['cheap_model', 'strong_model']),
  def('route_shadow_eval_plan', 'Prove "no quality drop" before switching',
    'WHEN TO USE: Plan a shadow test on your own traffic that proves a cheaper supported model is not worse than the current one: samples needed (non-inferiority, your margin/confidence/power), exact eval cost and payback days.',
    { current_model: quality.current_model, candidate_model: { type: 'string' }, judge_model: { type: 'string' }, baseline_pass_rate: { type: 'number', default: 0.9 }, margin: { type: 'number', default: 0.02 },
      alpha: { type: 'number', default: 0.05 }, power: { type: 'number', default: 0.8 }, daily_requests: { type: 'number' }, channels: quality.channels, ...workload }, ['current_model', 'candidate_model']),
  def('route_replay_savings', 'Replay your usage log through the router',
    'WHEN TO USE: Re-price a real usage export (up to 2000 rows of {model, usage}) as if routed among your supported models, with the saving attributed to each lever. Counterfactual and exact; nothing is sent anywhere.',
    { records: { type: 'array', maxItems: 2000, items: { type: 'object' } }, supported_models: supported, ...quality, deadline_hours: workload.deadline_hours, latency_tolerant: workload.latency_tolerant }, ['records', 'supported_models']),
  def('route_deadline_tiering', 'Deadline-aware service tier choice',
    'WHEN TO USE: For async or background jobs, compare standard, batch, flex and priority tiers of your supported models on your channels, mark which meet the deadline, and pick the cheapest feasible one. Same weights per model.',
    { supported_models: supported, channels: quality.channels, ...workload }, ['supported_models']),
  def('route_context_split_vs_switch', 'Long prompt: trim, split or switch',
    'WHEN TO USE: A prompt is near a context window or a long-context price tier. Prices keeping it as is, trimming to the tier boundary, splitting into calls with a shared prefix, or moving to another supported model that fits (quality-gated).',
    { model: { type: 'string' }, supported_models: supported, shared_prefix_tokens: tok, ...quality, ...workload }, ['model', 'prompt_tokens']),
  def('route_output_budget_guard', 'Per-request budget to max_tokens',
    'WHEN TO USE: Turn a per-request dollar budget into a safe max_tokens for each supported model at your prompt size (tier-aware), capped by max output and context, so a runaway answer cannot overspend.',
    { supported_models: supported, budget_usd: { type: 'string' }, channels: quality.channels, ...workload }, ['supported_models', 'budget_usd']),
  def('route_compile_policy', 'Compile the route for your gateway',
    'WHEN TO USE: Turn an ordered list of your supported models into ready configs for LiteLLM, OpenRouter, Vercel AI SDK and Cloudflare AI Gateway. Pass the order from auto_route_task_by_quality_tier or route_same_weights_failover.',
    { ordered_models: supported, formats: { type: 'array', items: { type: 'string', enum: ['litellm', 'openrouter', 'vercel-ai-sdk', 'cloudflare-ai-gateway'] } }, name: { type: 'string' } }, ['ordered_models']),
  def('route_fleet_mix', 'Route a whole agent fleet by task class',
    'WHEN TO USE: Several task classes (planning, coding, summarising…) each with its own token shape, daily volume and current model. Routes every class among your supported models and returns the monthly cost before and after with the levers used.',
    { classes: { type: 'array', maxItems: 20, items: { type: 'object' }, description: 'Each: {name, current_model, prompt_tokens, cached_prefix_tokens, output_tokens, requests (per day), deadline_hours, latency_tolerant}' },
      supported_models: supported, ...quality, days: { type: 'integer', default: 30 } }, ['classes', 'supported_models']),
];

// ---------- handlers ----------
const out = (tool, ctx, body) => ({ tool_executed: tool, plan: ctx.plan?.id || 'free', evaluated_at: new Date(ctx.now ?? Date.now()).toISOString(), ...body });
async function resolveOne(ctx, q) {
  if (!q) return null;
  const r = await ctx.getModel(String(q)).catch(() => null);
  return r?.doc && (r.confidence ?? 0) >= 0.9 ? r.doc : null;
}
async function resolveMany(ctx, list, cap = 30) {
  const ids = [...new Set((Array.isArray(list) ? list : []).map(String).filter(Boolean))].slice(0, cap);
  const docs = await Promise.all(ids.map((q) => resolveOne(ctx, q)));
  const map = new Map(), byQuery = new Map(), unresolved = [];
  ids.forEach((q, i) => { if (docs[i]) { map.set(docs[i].id, docs[i]); byQuery.set(q, docs[i].id); } else unresolved.push(q); });
  return { docs: [...map.values()], map, byQuery, unresolved, queried: ids };
}
async function scoreMap(ctx, scores) {
  const m = new Map();
  if (!scores || typeof scores !== 'object') return m;
  for (const [k, v] of Object.entries(scores).slice(0, 60)) { const d = await resolveOne(ctx, k); if (d && Number.isFinite(Number(v))) m.set(d.id, Number(v)); }
  return m;
}
const floorOf = (a) => (Number.isFinite(Number(a.quality_floor)) ? Math.max(0, Number(a.quality_floor)) : 1);
const bad = (tool, ctx, status, note) => out(tool, ctx, { status, note });

export const routerHandlers = {
  async auto_route_task_by_quality_tier(a, ctx) {
    const T = 'auto_route_task_by_quality_tier';
    let list = a.supported_models;
    if (!Array.isArray(list) || !list.length) {
      if (Array.isArray(a.vendors) && a.vendors.length) {
        const idx = await ctx.index();
        const v = new Set(a.vendors.map((x) => String(x).toLowerCase()));
        list = idx.filter((e) => v.has(e.vendor) && String(e.ch || '').startsWith('vendor:')).sort((x, y) => (y.pop || 0) - (x.pop || 0)).slice(0, 30).map((e) => e.id);
      } else return bad(T, ctx, 'NEEDS_SUPPORTED_MODELS', 'Pass supported_models: the models your agent can call. The router never picks a model outside that list. list_supported_models or discover_and_probe_account_models help build it.');
    }
    const wl = R.workloadOf({ ...a, prompt_tokens: a.prompt_tokens ?? a.context_tokens });
    if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD', 'Token counts must be non-negative integers and cached_prefix_tokens <= prompt_tokens.');
    const { docs, unresolved } = await resolveMany(ctx, list);
    const scores = await scoreMap(ctx, a.quality_scores);
    let baseline = await resolveOne(ctx, a.current_model || a.baseline_model);
    if (!baseline) { const best = docs.map((d) => [d, R.scoreOf(d, scores)]).filter(([, s]) => s.score !== null).sort((x, y) => y[1].score - x[1].score)[0]; baseline = best?.[0] || null; }
    const res = R.selectRoute({ docs, baseline, wl, scores, floor: floorOf(a), allowed: a.channels, now: ctx.now });
    return out(T, ctx, { ...res, supported_models_resolved: docs.map((d) => d.id), supported_models_unresolved: unresolved,
      baseline_source: a.current_model || a.baseline_model ? 'current_model' : baseline ? 'highest_scored_supported_model' : null, automatic_model_switch: false });
  },
  async route_same_weights_failover(a, ctx) {
    const T = 'route_same_weights_failover', doc = await resolveOne(ctx, a.model), wl = R.workloadOf(a);
    if (!doc) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    return out(T, ctx, R.sameWeightsFailover({ doc, wl, allowed: a.channels, now: ctx.now }));
  },
  async route_switch_penalty(a, ctx) {
    const T = 'route_switch_penalty', [from, to] = await Promise.all([resolveOne(ctx, a.from_model), resolveOne(ctx, a.to_model)]);
    const prefix = toCount(a.prefix_tokens), nt = toCount(a.new_tokens_per_turn ?? 1000), o = toCount(a.output_tokens ?? 500);
    if (!from || !to) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if ([prefix, nt, o].includes(null)) return bad(T, ctx, 'INVALID_TOKENS');
    return out(T, ctx, R.switchPenalty({ from, to, prefix, newTokens: nt, output: o, turns: Math.max(1, Number(a.turns) || 20),
      timeoutRateFrom: Number(a.timeout_rate_from) || 0, timeoutRateTo: Number(a.timeout_rate_to) || 0, allowed: a.channels, now: ctx.now }));
  },
  async route_cascade_breakeven(a, ctx) {
    const T = 'route_cascade_breakeven', [cheap, strong] = await Promise.all([resolveOne(ctx, a.cheap_model), resolveOne(ctx, a.strong_model)]), wl = R.workloadOf(a);
    if (!cheap || !strong) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    const acc = a.acceptance_rate === undefined ? null : Number(a.acceptance_rate);
    return out(T, ctx, R.cascade({ cheap, strong, wl: { ...wl, N: 1n }, acceptance: Number.isFinite(acc) ? acc : null, checkTokens: toCount(a.check_tokens ?? 0) ?? 0n,
      timeoutRateCheap: Number(a.timeout_rate_cheap) || 0, allowed: a.channels, now: ctx.now }));
  },
  async route_shadow_eval_plan(a, ctx) {
    const T = 'route_shadow_eval_plan', [b, c, j] = await Promise.all([resolveOne(ctx, a.current_model), resolveOne(ctx, a.candidate_model), resolveOne(ctx, a.judge_model)]), wl = R.workloadOf(a);
    if (!b || !c) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    const num = (v, d, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
    return out(T, ctx, R.shadowEvalPlan({ baseline: b, candidate: c, judge: j, wl, passRate: num(a.baseline_pass_rate, 0.9, 0.01, 0.99), margin: num(a.margin, 0.02, 0.001, 0.5),
      alpha: num(a.alpha, 0.05, 0.001, 0.5), power: num(a.power, 0.8, 0.5, 0.999), dailyRequests: num(a.daily_requests, 0, 0, 1e12), allowed: a.channels, now: ctx.now }));
  },
  async route_replay_savings(a, ctx) {
    const T = 'route_replay_savings', rows = (Array.isArray(a.records) ? a.records : []).slice(0, 2000);
    const { docs, map, unresolved } = await resolveMany(ctx, a.supported_models);
    const extra = await resolveMany(ctx, [...new Set(rows.map((r) => r?.model).filter(Boolean))], 40);
    const lookup = new Map([...map, ...extra.map]);
    const recs = [];
    for (const r of rows) {
      const n = normalizeUsage(r?.usage ?? r ?? {});
      const id = extra.byQuery.get(String(r?.model)) || null;
      if (!id || !n.ok) { recs.push({ model_id: null }); continue; }
      recs.push({ model_id: id, channel: r.channel, usage: { input: n.input, cache_read: n.cache_read, cache_write: n.cache_write + n.cache_write_5m + n.cache_write_1h, output: n.output } });
    }
    // Candidates are only the supported models; the as-billed model itself is always a same-weights option.
    const res = R.replay({ records: recs, supportedDocs: docs, lookup, baseline: null, floor: floorOf(a), scores: await scoreMap(ctx, a.quality_scores), allowed: a.channels, now: ctx.now,
      deadlineHours: Number(a.deadline_hours) || 0, latencyTolerant: !!a.latency_tolerant });
    return out(T, ctx, { ...res, supported_models_unresolved: unresolved, models_in_log_unresolved: extra.unresolved });
  },
  async route_deadline_tiering(a, ctx) {
    const T = 'route_deadline_tiering', { docs, unresolved } = await resolveMany(ctx, a.supported_models), wl = R.workloadOf(a);
    if (!docs.length) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    return out(T, ctx, { ...R.deadlineTiering({ docs, wl, allowed: a.channels, now: ctx.now }), supported_models_unresolved: unresolved });
  },
  async route_context_split_vs_switch(a, ctx) {
    const T = 'route_context_split_vs_switch', doc = await resolveOne(ctx, a.model), wl = R.workloadOf(a);
    if (!doc) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    const { docs } = await resolveMany(ctx, a.supported_models || []);
    return out(T, ctx, R.contextPlan({ doc, others: docs, wl, sharedPrefix: toCount(a.shared_prefix_tokens ?? 0) ?? 0n, scores: await scoreMap(ctx, a.quality_scores), floor: floorOf(a), allowed: a.channels, now: ctx.now }));
  },
  async route_output_budget_guard(a, ctx) {
    const T = 'route_output_budget_guard', { docs, unresolved } = await resolveMany(ctx, a.supported_models), wl = R.workloadOf(a);
    if (!docs.length) return bad(T, ctx, 'MODEL_NOT_IN_LEDGER'); if (!wl) return bad(T, ctx, 'INVALID_WORKLOAD');
    return out(T, ctx, { ...R.outputBudget({ docs, wl, budgetUsd: a.budget_usd, allowed: a.channels, now: ctx.now }), supported_models_unresolved: unresolved });
  },
  async route_compile_policy(a, ctx) {
    const T = 'route_compile_policy', ids = (Array.isArray(a.ordered_models) ? a.ordered_models : []).slice(0, 30);
    const docs = (await Promise.all(ids.map((q) => resolveOne(ctx, q)))).filter(Boolean);
    return out(T, ctx, { ...R.compilePolicy({ ordered: docs, formats: Array.isArray(a.formats) && a.formats.length ? a.formats : undefined, name: String(a.name || 'etuki-route').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'etuki-route' }),
      unresolved: ids.filter((q, i) => !docs[i]) });
  },
  async route_fleet_mix(a, ctx) {
    const T = 'route_fleet_mix', { docs, unresolved } = await resolveMany(ctx, a.supported_models);
    const classes = [];
    for (const k of (Array.isArray(a.classes) ? a.classes : []).slice(0, 20)) {
      const wl = R.workloadOf(k); const baseline = await resolveOne(ctx, k?.current_model);
      if (wl && baseline) classes.push({ name: String(k.name || baseline.id).slice(0, 60), wl, baseline });
    }
    return out(T, ctx, { ...R.fleetMix({ classes, docs, scores: await scoreMap(ctx, a.quality_scores), floor: floorOf(a), allowed: a.channels, now: ctx.now, days: Math.max(1, Math.min(366, Number(a.days) || 30)) }),
      supported_models_unresolved: unresolved });
  },
};
