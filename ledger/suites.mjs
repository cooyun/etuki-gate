// Task-level tools. Each one groups narrow calculations that answer the same kind of question behind a `mode`
// argument, so an agent sees ~21 clearly separated tools instead of 56 near-siblings. Every original tool name keeps
// working when called directly (hidden from tools/list), and returns exactly what it returned before.
import { ROUTER_TOOL_DEFS } from './router-tools.mjs';
import { LEDGER_TOOL_DEFS } from './ledger-tools.mjs';

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const BY_NAME = Object.fromEntries([...ROUTER_TOOL_DEFS, ...LEDGER_TOOL_DEFS].map((d) => [d.name, d]));

// suite -> { title, when, notFor, modes: { mode: member tool } }
export const SUITES = {
  route_plan: {
    title: 'Routing plans across the models and channels you can call',
    when: 'Plan HOW traffic is routed once you know which models your agent supports: failover, cascades, mid-session switches, batch/flex tiers, budgets, policies and fleet mixes.',
    notFor: 'To pick one model for one task now, use auto_route_task_by_quality_tier.',
    modes: { failover: 'route_same_weights_failover', switch_penalty: 'route_switch_penalty', cascade: 'route_cascade_breakeven', shadow_eval: 'route_shadow_eval_plan',
      replay: 'route_replay_savings', deadline: 'route_deadline_tiering', context_split: 'route_context_split_vs_switch', output_budget: 'route_output_budget_guard',
      compile_policy: 'route_compile_policy', fleet_mix: 'route_fleet_mix', pareto: 'route_pareto_frontier', vendor_concentration: 'route_vendor_concentration' },
  },
  ledger_proof: {
    title: 'Price provenance: past prices, history, evidence, proofs and disputes',
    when: 'Answer "what did it cost then, who published it, can I prove it, is it fresh enough to act on".',
    notFor: 'To price a receipt today, use reconcile_usage_receipt.',
    modes: { price_at_time: 'ledger_price_at_time', history: 'ledger_price_history', evidence: 'ledger_evidence_trace', merkle_proof: 'ledger_merkle_proof',
      dispute_bundle: 'ledger_dispute_bundle', freshness: 'ledger_freshness_guard' },
  },
  market_compare: {
    title: 'Market view: channel spreads, price moves, vendor lead time, source disagreements, percentile',
    when: 'Compare one model or your token mix against the market: every channel selling the same weights, recent price changes, where sources disagree, where a price ranks.',
    notFor: 'To find cheaper models for one task, use auto_route_task_by_quality_tier; to list models, use list_supported_models.',
    modes: { channel_spread: 'market_channel_spread', price_moves: 'market_price_moves_impact', vendor_lead_time: 'market_vendor_lead_time',
      source_disagreements: 'market_source_disagreements', percentile: 'market_price_percentile' },
  },
  cache_planner: {
    title: 'Prompt-cache planning: schedule, break-even, eligibility, chargeback, keep-alive',
    when: 'Plan caching for a prefix across known request times or several models: cheapest write/read schedule, reuses needed to break even, which models can cache it, cost split between teams, keep-alive pings.',
    notFor: 'One receipt: analyze_same_model_cache. One session TTL choice: pin_single_model_prefix_cache. Request layout: optimize_prompt_cache_layout. Payload audit: audit_prompt_cache_payload.',
    modes: { schedule: 'cache_schedule_optimizer', breakeven: 'cache_breakeven_reuses', eligibility: 'cache_eligibility_matrix', chargeback: 'cache_shared_prefix_chargeback', keepalive: 'cache_keepalive_economics' },
  },
  context_cost: {
    title: 'Context size economics across models: tier matrix, crossovers, 1T curve, trimming',
    when: 'Compare prompt-size price tiers across several models, find where two models swap places, see cost up to 10^12 tokens, or price which parts of a prompt to cut.',
    notFor: 'One model\u2019s tier boundaries: check_context_cliff. Folding logs out of a context: compress_and_fold_context.',
    modes: { tier_matrix: 'tier_cliff_matrix', crossover: 'cost_crossover_points', fill_curve: 'context_fill_cost_curve', trim: 'prompt_trim_value' },
  },
  finance_plan: {
    title: 'Finance: budget runway, commit break-even, invoice lines, unit economics, showback, reasoning budget',
    when: 'Turn usage into money decisions: how long a budget lasts, whether a commitment pays, the invoice you should expect, cost per business unit, allocation by any grouping, effort-level budgets.',
    notFor: 'Finding where a team bill leaks: attribute_team_spend_waste.',
    modes: { runway: 'finance_budget_runway', commit: 'finance_commit_breakeven', invoice: 'finance_invoice_lines', unit_economics: 'finance_unit_economics',
      showback: 'finance_showback', reasoning_budget: 'finance_reasoning_budget' },
  },
  bill_forensics: {
    title: 'Billing arithmetic from counters and a charge: which model, missing counter, counter lint, conventions',
    when: 'You have a charge and usage counters but not the full story: identify the model/channel that produced the charge, solve for one unknown counter, lint impossible counters, convert between OpenAI/Anthropic/Gemini counting.',
    notFor: 'Checking a receipt against a known model: reconcile_usage_receipt. Suspected silent model swap by a reseller: detect_model_downgrade_and_substitution.',
    modes: { identify_model: 'bill_identify_model_from_charge', reverse_tokens: 'bill_reverse_tokens', counter_lint: 'bill_usage_counter_lint', convert: 'bill_convert_usage_convention' },
  },
};
export const SUITE_NAMES = Object.keys(SUITES);
export const MEMBER_TO_SUITE = Object.fromEntries(Object.entries(SUITES).flatMap(([s, d]) => Object.entries(d.modes).map(([m, t]) => [t, { suite: s, mode: m }])));
export const MERGED_TOOL_NAMES = Object.keys(MEMBER_TO_SUITE);

/** The member tool a call resolves to (the name itself for anything that is not a suite). */
export function resolveTool(name, args) {
  const s = SUITES[name];
  if (!s) return name;
  return s.modes[String(args?.mode || '')] || name;
}

function suiteDef(name, s) {
  const props = { mode: { type: 'string', enum: Object.keys(s.modes), description: 'Which calculation to run (see the list in the description).' } };
  const lines = [];
  for (const [mode, tool] of Object.entries(s.modes)) {
    const d = BY_NAME[tool]; if (!d) continue;
    const p = d.inputSchema?.properties || {}; const req = d.inputSchema?.required || [];
    for (const [k, v] of Object.entries(p)) if (!props[k]) props[k] = v;
    lines.push(`- ${mode}: ${d.title}${req.length ? ` (needs ${req.join(', ')})` : ''}`);
  }
  const description = `WHEN TO USE: ${s.when}\nMODES:\n${lines.join('\n')}\nNOT FOR: ${s.notFor}\nAll prices come from the signed ledger; unknown prices are null, never $0.`;
  return { name, title: s.title, description, annotations: { title: s.title, ...ro },
    inputSchema: { type: 'object', additionalProperties: true, properties: props, required: ['mode'] } };
}
export const SUITE_DEFS = SUITE_NAMES.map((n) => suiteDef(n, SUITES[n]));

/** Handlers for the suites, delegating to the member handlers. */
export function suiteHandlers(H) {
  const out = {};
  for (const [name, s] of Object.entries(SUITES)) {
    out[name] = async (a, ctx) => {
      const tool = s.modes[String(a?.mode || '')];
      if (!tool || !H[tool]) return { tool_executed: name, status: 'NEEDS_MODE', modes: Object.keys(s.modes), hint: `Pass mode: one of ${Object.keys(s.modes).join(', ')}.` };
      const { mode, ...rest } = a;
      const r = await H[tool](rest, ctx);
      return { ...r, tool_executed: name, mode, resolved_tool: tool };
    };
  }
  return out;
}
