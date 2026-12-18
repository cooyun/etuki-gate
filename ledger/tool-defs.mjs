import { AUTO_ROUTE_DEF, ROUTER_TOOL_DEFS } from './router-tools.mjs';
import { LEDGER_TOOL_DEFS, JOB_TOOL_DEF } from './ledger-tools.mjs';
import { SUITE_DEFS, MERGED_TOOL_NAMES } from './suites.mjs';
import { TASK_ECON_PROPS } from './task-economics.mjs';
import { TRUST_TOOL_DEF } from './trust-tools.mjs';
// The Etuki MCP tools (count = TOOL_DEFS.length, the single source for every surface): names are stable; behaviour is backed by the collected ledger.
const usageSchema = {
  type: 'object', additionalProperties: true,
  description: 'Provider usage counters exactly as returned (OpenAI, Anthropic, Gemini, Bedrock, Azure, OpenRouter, LiteLLM). Token counts may be strings for values above 2^53. Never include prompt text.',
  properties: {
    prompt_tokens: { type: ['integer', 'string'] }, completion_tokens: { type: ['integer', 'string'] }, prompt_tokens_details: { type: 'object' },
    input_tokens: { type: ['integer', 'string'] }, output_tokens: { type: ['integer', 'string'] }, cache_read_input_tokens: { type: ['integer', 'string'] },
    cache_creation_input_tokens: { type: ['integer', 'string'] }, cache_creation: { type: 'object', description: '{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}' },
    promptTokenCount: { type: ['integer', 'string'] }, cachedContentTokenCount: { type: ['integer', 'string'] }, candidatesTokenCount: { type: ['integer', 'string'] }, thoughtsTokenCount: { type: ['integer', 'string'] },
  },
};
const modelProp = { type: 'string', description: 'Any model id or name from any provider, SDK, cloud or gateway (e.g. "claude-haiku-5.5", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "models/gemini-2.5-pro", "openai/gpt-4o-2024-11-20"). Resolved against the ledger; ambiguous names return candidates.' };
const channelProp = { type: 'string', description: 'Billing channel: "auto" (vendor first), "vendor:anthropic", "cloud:aws-bedrock", "cloud:gcp-vertex", "cloud:azure", "router:openrouter", "host:<name>". List channels with list_supported_models.' };
const atProp = { type: 'string', description: 'ISO time of the request. Prices are taken as they were in effect at that moment (price time machine).' };
const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOL_DEFS = [
  { name: 'attribute_team_spend_waste', title: 'Team & enterprise bill audit: where exactly the money leaks',
    description: 'WHEN TO USE: Audit a team or enterprise usage export (CSV/JSONL/JSON rows). Reprices every request on the ledger and pinpoints each leak to one of nine request stages (model choice, channel, prompt cache, cache writes, context tier, output, retries, service tier, invoice) and to the exact team > project > key > endpoint > model > channel, with first/last seen, the commit or prompt fingerprint that triggered it, evidence rows and the fix. Streams progress when the client sends a progressToken. Reprices every row on the ledger for any model, flags reseller/router markup per channel, long-context tier crossings, cache-miss bleed, runaway retry loops and burn spikes, and when rows carry prefix_fingerprint/commit it attributes cache-hit collapses to the commit that changed the prefix. OUTPUT: per-account ledger totals, markup ratios, waste findings in USD and alert payloads.',
    annotations: { title: 'Team spend attribution', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      records: { type: 'array', description: 'Rows: timestamp, account/api_key, endpoint/project, model, channel, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, billed_usd, optional prefix_fingerprint and commit.' },
      csv_text: { type: 'string', description: 'Raw CSV or JSONL export text.' }, rates_override: { type: 'object' },
      max_account_hour_usd: { type: 'number' }, min_cache_hit_pct: { type: 'number' }, loop_calls_per_5m: { type: 'number' },
      endpoint_policy: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Allowed models per endpoint/agent, e.g. {"support-agent": ["anthropic/claude-haiku-5-5"]}.' },
      max_key_hour_usd: { type: 'number', description: 'Alert when one API key spends more than this in a clock hour.' },
      tolerance_usd: { type: 'string' }, input_includes_cache: { type: 'boolean', description: 'Default for rows that do not say whether input_tokens includes cached tokens.' } } } },
  { name: 'audit_prompt_cache_payload', title: 'Prompt-cache breaker audit with prefix fingerprints',
    description: 'WHEN TO USE: Static, deterministic audit of an OpenAI/Anthropic/Gemini/DeepSeek/any OpenAI-compatible request payload, a multi-turn sequence or client-side prefix hashes. Finds timestamps, UUIDs, unstable tool order and volatile bytes before cache breakpoints, checks the model\'s minimum cacheable length from vendor docs, emits stable per-block prefix fingerprints for CI drift tracking, and prices the monthly waste on the ledger. For zero egress pass redacted_prefix_hashes[] or run the local stdio server.',
    annotations: { title: 'Audit prompt-cache payload', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      provider: { type: 'string', enum: ['auto', 'anthropic', 'openai', 'deepseek', 'google', 'other'], default: 'auto' }, model: modelProp,
      system: { type: 'array' }, system_text: { type: 'string' }, messages: { type: 'array' }, tools: { type: 'array' }, turns: { type: 'array' },
      redacted_prefix_hashes: { type: 'array' }, prefix_tokens: { type: ['integer', 'string'] }, monthly_requests: { type: 'integer' }, rates_override: { type: 'object' } } } },
  { name: 'get_model_identity', title: 'Inspect authenticated gateway model observation',
    description: 'WHEN TO USE: Compare the requested, forwarded and reported model/effort labels of one authenticated Etuki gateway request (request_id or install_id). Labels are resolved against the ledger so aliases from any provider line up. Not weight attestation. For bill-level substitution evidence use detect_model_downgrade_and_substitution.',
    annotations: { title: 'Gateway model identity', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { request_id: { type: 'string' }, install_id: { type: 'string' } } } },
  { name: 'analyze_same_model_cache', title: 'Same-model cache economics for one receipt',
    description: 'WHEN TO USE: For one receipt on a fixed model and channel, price what the same tokens cost with the reported cache, without cache, and with an additional reusable prefix warmed. Tier-aware for any context size; refuses to guess unknown rates.',
    annotations: { title: 'Same-model cache economics', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, required: ['model', 'usage'], properties: { model: modelProp, channel: channelProp, usage: usageSchema, actual_billed_usd: { type: 'string' }, reusable_uncached_tokens: { type: ['integer', 'string'] }, at: atProp } } },
  { name: 'detect_model_downgrade_and_substitution', title: 'Bill fingerprinting: which model\'s prices produced this charge?',
    description: 'WHEN TO USE: Given only usage counters and the amount charged (by a reseller, router or gateway), search every model and channel in the ledger for rate cards that reproduce the charge exactly. Flags SUBSTITUTION_SUSPECTED when the claimed model cannot produce the charge but another can. Optionally merges an authenticated gateway observation (request_id/install_id).',
    annotations: { title: 'Bill fingerprinting', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { claimed_model: modelProp, usage: usageSchema, actual_billed_usd: { type: 'string' }, relative_tolerance: { type: 'string', default: '0.005' }, request_id: { type: 'string' }, install_id: { type: 'string' }, model: modelProp } } },
  AUTO_ROUTE_DEF,
  { name: 'discover_and_probe_account_models', title: 'Vendor-first new model radar',
    description: 'WHEN TO USE: List models first seen in vendor model APIs and pricing pages (and when aggregators caught up), with their ledger status. Returns copy-paste probe commands so a user can check their own account locally; API keys are never accepted by the hosted tool.',
    annotations: { title: 'New model radar', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { vendor: { type: 'string' }, days: { type: 'integer', default: 14 }, priced_only: { type: 'boolean', default: false } } } },
  { name: 'compress_and_fold_context', title: 'Deterministic context folding with priced savings',
    description: 'WHEN TO USE: Fold logs, stack traces, repeated lines, ANSI codes, long base64 and minifiable JSON in context you are about to send. Deterministic, reversible markers; returns the folded text and the saving priced on the ledger for the target model (tier crossings included).',
    annotations: { title: 'Context folding', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, model: modelProp, tokens_before: { type: ['integer', 'string'] }, max_repeat: { type: 'integer', default: 2 } } } },
  { name: 'pin_single_model_prefix_cache', title: 'Cache TTL economics for a reused prefix',
    description: 'WHEN TO USE: Plan a session on one model: simulate every cache TTL the channel sells (e.g. 5 minutes vs 1 hour writes, explicit storage-hour caches, automatic prefix caching) against your real request spacing, check the minimum cacheable length, and return the cheapest strategy with breakeven reads.',
    annotations: { title: 'Prefix cache TTL plan', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { model: modelProp, channel: channelProp, prefix_tokens: { type: ['integer', 'string'] }, turns: { type: 'integer', default: 10 }, interval_seconds: { type: 'number', default: 60 }, request_offsets_seconds: { type: 'array', items: { type: 'number' } } } } },
  { name: 'reconcile_usage_receipt', title: 'Exact receipt reconciliation with variance explanation',
    description: 'WHEN TO USE: Reconcile one receipt for any model and channel: exact decimal cost from the tiered ledger as in effect at the request time, verdict (MATCH, ABOVE/BELOW_RATE_CARD, TIER_UNVERIFIED, UNKNOWN_RATE, INDICATIVE_STALE, UNVERIFIED_RATE when a rate rests on one secondary source), and when the amount differs, the billing interpretations that reproduce it exactly (TTL, inference geo, batch, service tier, uncounted cache discount, double counting, long-context tier, channel markup).',
    annotations: { title: 'Receipt reconciliation', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, required: ['model'], properties: { model: modelProp, channel: channelProp, usage: usageSchema,
      prompt_tokens: { type: ['integer', 'string'] }, completion_tokens: { type: ['integer', 'string'] }, cached_tokens: { type: ['integer', 'string'] },
      actual_billed_usd: { type: 'string' }, at: atProp, inference_geo: { type: 'string' }, batch: { type: 'boolean' }, service_tier: { type: 'string' }, tolerance_usd: { type: 'string' }, explain: { type: 'boolean' },
      allow_single_source: { type: 'boolean', description: 'Reconcile against rates backed by a single secondary source (default false: estimate only, verdict UNVERIFIED_RATE).' },
      ...TASK_ECON_PROPS } } },
  { name: 'optimize_prompt_cache_layout', title: 'Prompt layout and breakpoint plan',
    description: 'WHEN TO USE: Given static prefix, dynamic middle and output sizes plus request rate, compare layouts (volatile-first vs static-first with breakpoints) on the ledger, check minimum cacheable length, and return where to place breakpoints for the vendor\'s caching model.',
    annotations: { title: 'Prompt layout plan', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { model: modelProp, channel: channelProp, static_prefix_tokens: { type: ['integer', 'string'] }, dynamic_mid_tokens: { type: ['integer', 'string'] }, completion_tokens: { type: ['integer', 'string'] }, requests: { type: 'integer', default: 100 }, interval_seconds: { type: 'number', default: 30 } } } },
  { name: 'check_context_cliff', title: 'Long-context tier boundaries at any scale',
    description: 'WHEN TO USE: Find every price-tier boundary for a model (e.g. 100K, 200K, 272K, or future 1M-1T tiers), the cost jump at each, tokens to trim, calls needed to stay under, context-window feasibility, a cost curve to 10^12 tokens and cheaper models that fit the same context.',
    annotations: { title: 'Context tier boundaries', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { model: modelProp, channel: channelProp, prompt_tokens: { type: ['integer', 'string'] }, output_tokens: { type: ['integer', 'string'] }, horizon: { type: 'boolean', default: false } } } },
  { name: 'list_supported_models', title: 'Search the full multi-source model ledger',
    description: 'WHEN TO USE: Search every model the ledger has seen across vendors, clouds, routers and hosts, with evidence status per channel, headline rates, context window and tier flags. Accepts any id format; returns pages.',
    annotations: { title: 'Model ledger search', ...ro },
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' }, provider: { type: 'string' }, channel: { type: 'string' }, status: { type: 'string', enum: ['any', 'ledger', 'verified'] }, min_context: { type: ['integer', 'string'] }, offset: { type: 'integer' }, limit: { type: 'integer' } } } },
  ...ROUTER_TOOL_DEFS,
  ...LEDGER_TOOL_DEFS,
  TRUST_TOOL_DEF,
  JOB_TOOL_DEF,
];
// Every callable definition (the 13 original tools, the task-level suites, the job tool and every merged
// narrow tool). Callers keep working with any of these names.
export const ALL_TOOL_DEFS = [...TOOL_DEFS.filter((t) => !MERGED_TOOL_NAMES.includes(t.name)), ...SUITE_DEFS, ...TOOL_DEFS.filter((t) => MERGED_TOOL_NAMES.includes(t.name))];
TOOL_DEFS.length = 0;
TOOL_DEFS.push(...ALL_TOOL_DEFS.filter((t) => !MERGED_TOOL_NAMES.includes(t.name)));
/** Callable names (listed + merged). */
export const TOOL_NAMES = ALL_TOOL_DEFS.map((t) => t.name);
/** Names shown in tools/list, docs and pricing. */
export const LISTED_TOOL_NAMES = TOOL_DEFS.map((t) => t.name);

// Tool groups. MCP clients can request a subset: /api/v1/mcp?toolsets=core,router (default: all).
export const CORE_TOOL_NAMES = ['attribute_team_spend_waste', 'audit_prompt_cache_payload', 'get_model_identity', 'analyze_same_model_cache', 'detect_model_downgrade_and_substitution',
  'auto_route_task_by_quality_tier', 'discover_and_probe_account_models', 'compress_and_fold_context', 'pin_single_model_prefix_cache', 'reconcile_usage_receipt',
  'optimize_prompt_cache_layout', 'check_context_cliff', 'list_supported_models'];
export function toolsetOf(name) {
  if (CORE_TOOL_NAMES.includes(name)) return 'core';
  if (name === 'get_compute_job') return 'jobs';
  if (/^(tier_cliff_matrix|cost_crossover_points|context_fill_cost_curve|prompt_trim_value)$/.test(name)) return 'context';
  if (name === 'context_cost') return 'context';
  return name.split('_')[0]; // route, ledger, market, cache, finance, bill
}
export const TOOLSETS = [...new Set(LISTED_TOOL_NAMES.map(toolsetOf))];
// ?toolsets=legacy lists every narrow tool as well (for clients pinned to the old names).
export const toolsFor = (sets) => {
  if (sets?.includes('legacy')) return ALL_TOOL_DEFS;
  return !sets || !sets.length || sets.includes('all') ? TOOL_DEFS : TOOL_DEFS.filter((t) => sets.includes(toolsetOf(t.name)) || t.name === 'get_compute_job');
};
