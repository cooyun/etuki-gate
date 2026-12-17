// Contracted rates and retries on top of list prices: what a completed task really costs.
//
// List prices are the start of the calculation. Teams with committed-use or enterprise discounts pay a multiple of
// list (contract_discount_multiplier), and every task carries retries. Retries are split by cause, because blending
// them makes a strong model on a flaky channel look expensive:
//   provider_infra_retry_rate  extra attempts per completed task caused by the provider or channel
//                              (HTTP 429, 5xx, overloaded, timeout, stream abort): a channel SLA cost
//   model_prompt_retry_rate    extra attempts caused by the answer (tool-call validation failure, compile error,
//                              immediate user correction): a model/prompt effectiveness cost
// Measure both locally with the /audit session parser or `etuki-saver report`, then pass them here.

const RATE_MAX = 2, MULT_MIN = 0.05, MULT_MAX = 5;
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const r8 = (x) => (x === null || !Number.isFinite(x) ? null : String(Math.round(x * 1e8) / 1e8));

export const TASK_ECON_PROPS = {
  contract_discount_multiplier: { type: ['number', 'object'], description: 'Your contracted price as a multiple of list (0.85 = 15% enterprise discount). A number applies to every price; an object maps a vendor ("anthropic"), channel ("cloud:bedrock") or model id to its multiplier, with "*" as the default.' },
  contract_rate_multiplier: { type: ['number', 'object'], description: 'Alias of contract_discount_multiplier.' },
  provider_infra_retry_rate: { type: 'number', minimum: 0, maximum: RATE_MAX, description: 'Extra attempts per completed task caused by the provider/channel (429, 5xx, timeouts, stream aborts). 0.04 = 4 retries per 100 tasks.' },
  model_prompt_retry_rate: { type: 'number', minimum: 0, maximum: RATE_MAX, description: 'Extra attempts per completed task caused by the answer (tool-call validation failures, compile errors, user corrections).' },
  observed_retry_rate: { type: 'number', minimum: 0, maximum: RATE_MAX, description: 'Alias of model_prompt_retry_rate when you only know one blended rate (it is then attributed to model/prompt).' },
  requests_per_task: { type: 'number', minimum: 1, description: 'Requests one completed task needs (default 1). Turns totals into cost per completed task.' },
};
const KEYS = Object.keys(TASK_ECON_PROPS);
export const wantsTaskEconomics = (a) => !!a && KEYS.some((k) => a[k] !== undefined && a[k] !== null);

/** Validated options, or { error } naming the bad argument. */
export function taskEconOptions(a = {}) {
  const m = a.contract_discount_multiplier ?? a.contract_rate_multiplier ?? 1;
  const okMult = (x) => Number.isFinite(x) && x >= MULT_MIN && x <= MULT_MAX;
  if (typeof m === 'object') { for (const [k, v] of Object.entries(m)) if (!okMult(Number(v))) return { error: 'INVALID_CONTRACT_MULTIPLIER', field: k }; }
  else if (!okMult(Number(m))) return { error: 'INVALID_CONTRACT_MULTIPLIER' };
  const infra = num(a.provider_infra_retry_rate) ?? 0, model = num(a.model_prompt_retry_rate ?? a.observed_retry_rate) ?? 0, rpt = num(a.requests_per_task) ?? 1;
  for (const [k, v] of [['provider_infra_retry_rate', infra], ['model_prompt_retry_rate', model]]) if (!Number.isFinite(v) || v < 0 || v > RATE_MAX) return { error: 'INVALID_RETRY_RATE', field: k };
  if (!Number.isFinite(rpt) || rpt < 1) return { error: 'INVALID_REQUESTS_PER_TASK' };
  return { multiplier: typeof m === 'object' ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Number(v)])) : Number(m), infra, model, rpt,
    blended_only: a.model_prompt_retry_rate === undefined && a.observed_retry_rate !== undefined };
}

/** The multiplier that applies to one priced line: model id, then channel, then vendor, then "*", then 1. */
export function multiplierFor(opts, { model, channel, vendor } = {}) {
  const m = opts.multiplier;
  if (typeof m === 'number') return { value: m, matched: 'all' };
  for (const [k, label] of [[model, 'model'], [channel, 'channel'], [vendor, 'vendor'], ['*', 'default']]) if (k && m[k] !== undefined) return { value: m[k], matched: `${label}:${k}` };
  return { value: 1, matched: 'none (list price)' };
}

/**
 * Cost per completed task from a list-price per-request amount.
 * @param {string|number} perRequestUsd list price of one request
 * @param {{ model?: string, channel?: string, vendor?: string }} who
 * @param {any} opts from taskEconOptions
 */
export function taskEconomics(perRequestUsd, who, opts) {
  const list = Number(perRequestUsd);
  if (!Number.isFinite(list)) return null;
  const mult = multiplierFor(opts, who);
  const first = list * opts.rpt * mult.value;
  const infra = first * opts.infra, model = first * opts.model;
  return {
    contract_pricing_basis: { list_usd_per_task: r8(list * opts.rpt), multiplier: mult.value, matched: mult.matched, contracted_usd_per_task: r8(first) },
    retry_attribution_breakdown: { first_attempt_cost_usd: r8(first), provider_infra_retry_cost_usd: r8(infra), model_or_prompt_retry_cost_usd: r8(model),
      provider_infra_retry_rate: opts.infra, model_prompt_retry_rate: opts.model, ...(opts.blended_only ? { note: 'Only a blended rate was given; it is attributed to model/prompt.' } : {}) },
    effective_cost_per_completed_task_usd: r8(first + infra + model),
    // Compare models on this one: provider retries belong to the channel, not to the model.
    model_comparable_cost_per_task_usd: r8(first + model),
  };
}

/** Adds task economics to auto_route / reconcile results. Returns the result unchanged when no option was given. */
export function decorateTaskEconomics(tool, a, out) {
  if (!wantsTaskEconomics(a) || !out || typeof out !== 'object') return out;
  const opts = taskEconOptions(a);
  if (opts.error) return { ...out, task_economics: { status: opts.error, field: opts.field ?? null } };
  const assumptions = 'Each retry is priced as one more attempt at the same contracted cost. A failed attempt the provider did not bill (most 429s) adds only its retry.';
  if (tool === 'auto_route_task_by_quality_tier' && out.workload) {
    const reqs = Math.max(1, Number(out.workload?.requests ?? 1) || 1);
    const per = (total, perReq) => (perReq != null ? perReq : total != null ? Number(total) / reqs : null);
    const vendorOf = (id) => String(id || '').split('/')[0];
    const ranked = (out.ranked || []).map((r) => ({ ...r, ...taskEconomics(per(r.total_usd, null), { model: r.model, channel: r.channel, vendor: vendorOf(r.model) }, opts) }))
      .sort((x, y) => Number(x.effective_cost_per_completed_task_usd ?? Infinity) - Number(y.effective_cost_per_completed_task_usd ?? Infinity));
    const b = out.baseline, d = out.decision;
    const be = b ? taskEconomics(per(b.total_usd, b.per_request_usd), { model: b.model, channel: b.channel, vendor: vendorOf(b.model) }, opts) : null;
    const de = d ? taskEconomics(per(d.total_usd, d.per_request_usd), { model: d.model, channel: d.channel, vendor: vendorOf(d.model) }, opts) : null;
    const top = ranked[0] || null;
    const changed = top && d && (top.model !== d.model || top.channel !== d.channel || top.variant !== d.variant);
    return { ...out, ranked, task_economics: { status: 'OK', basis: 'contract and retries applied per ranked option; ranking by effective cost per completed task', assumptions,
      baseline: be, decision: de, contract_adjusted_decision: changed ? { model: top.model, channel: top.channel, variant: top.variant, quality_guarantee: top.quality_guarantee,
        effective_cost_per_completed_task_usd: top.effective_cost_per_completed_task_usd, note: 'Your contract changes the cheapest option; list-price decision kept above for reference.' } : null } };
  }
  if (tool === 'reconcile_usage_receipt' && out.expected_usd != null) {
    const id = out.resolution?.resolved_id || a.model; const vendor = String(id || '').split('/')[0];
    const mult = multiplierFor(opts, { model: id, channel: out.channel || out.rate_source?.channel || a.channel, vendor });
    const contracted = Number(out.expected_usd) * mult.value;
    const billed = a.actual_billed_usd != null && a.actual_billed_usd !== '' ? Number(a.actual_billed_usd) : null;
    const v = billed === null ? null : billed - contracted;
    const tol = Math.max(Number(a.tolerance_usd ?? 0) || 0, 1e-9);
    return { ...out, task_economics: { status: 'OK', contract_pricing_basis: { list_expected_usd: String(out.expected_usd), multiplier: mult.value, matched: mult.matched, contracted_expected_usd: r8(contracted) },
      contract_variance_usd: r8(v), contract_verdict: v === null ? 'NO_BILLED_AMOUNT' : Math.abs(v) <= tol ? 'MATCHES_CONTRACT' : v > 0 ? 'ABOVE_CONTRACT' : 'BELOW_CONTRACT',
      ...taskEconomics(out.expected_usd, { model: id, vendor }, opts), assumptions } };
  }
  return { ...out, task_economics: { status: 'NOT_APPLICABLE_TO_TOOL', applies_to: ['auto_route_task_by_quality_tier', 'reconcile_usage_receipt'] } };
}
