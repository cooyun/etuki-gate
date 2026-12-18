// Machine documents generated from live ledger facts and tool definitions (no hand-written counts).
import { TOOL_DEFS } from './tool-defs.mjs';
import { PLANS } from './plans.mjs';

const SITE = 'https://www.etuki.com';

export function llmsTxt(f, { full = false, brief = null } = {}) {
  const lines = [
    '# Etuki — LLM API pricing ledger and FinOps tools',
    '',
    f ? `> Data epoch ${f.data_epoch}. ${f.models_total} models (${f.models_ledger_grade} with vendor-published prices), ${f.vendors} vendors, ${f.channels} billing channels. Sources healthy: ${f.sources_ok}/${f.sources_total}.` : '> The ledger is being collected; counts appear after the first run.',
    '',
    'Prices are collected from vendor pricing pages and vendor model APIs first, then checked against OpenRouter, LiteLLM, models.dev, Helicone and Artificial Analysis. Each price carries its source URL, retrieval time and a SHA-256 of the fetched page. Unknown prices are null, never $0. Estimates are not provider invoices.',
    '',
    '## Use it',
    `- Hosted MCP (Streamable HTTP): ${SITE}/api/v1/mcp  — \`claude mcp add --transport http etuki-finops ${SITE}/api/v1/mcp\``,
    '- Local MCP (runs every tool on your machine with a signed ledger copy): `npx -y etuki-finops-mcp`',
    `- REST: ${SITE}/api/v1/ledger (search, model, facts, radar, changes, brief, pack, POST tool/{name})`,
    `- OpenAPI: ${SITE}/openapi.json`,
    `- Daily brief: ${SITE}/brief (RSS ${SITE}/brief/rss.xml)`,
    `- Models: ${SITE}/models`,
    `- Methodology: ${SITE}/methodology`,
    `- Measured network (real billed vs list price, model substitution, cache hits from opt-in meters): ${SITE}/network (JSON ${SITE}/api/v1/network)`,
    `- Channel probes (tokenizer fingerprint: does a router serve the model family it names; prompt-cache pass-through; hidden tokens per request; signed daily runs): ${SITE}/probes (JSON ${SITE}/api/v1/probes)`,
    '- Local per-request meter: `npx -y etuki-saver proxy`, then `npx etuki-saver report`',
    '',
    `## MCP tools (${TOOL_DEFS.length}, available on every plan)`,
    ...TOOL_DEFS.map((t) => `- ${t.name}: ${t.title}${full ? ` — ${t.description}` : ''}`),
    '',
    '## Plans (limits differ; tools do not)',
    ...PLANS.map((p) => `- ${p.name}: ${p.price.from ? 'from ' : ''}$${p.price.monthly}/mo${p.price.yearly ? ` or $${p.price.yearly}/yr` : ''}, ${p.limits.hosted_calls_per_day ?? 'unlimited'} hosted calls/day`),
    '',
    '## Verify',
    `- Signed ledger manifest (Merkle root, Ed25519): ${SITE}/api/v1/ledger/pack`,
    `- Per-model leaf hashes: ${SITE}/api/v1/ledger/pack/leaves/0`,
    `- Source health: ${SITE}/api/v1/ledger/health`,
    '',
    '## Contact',
    '- support@etuki.com (support, billing, security reports; see /.well-known/security.txt)',
  ];
  if (full && f?.sources) lines.push('', '## Sources', ...f.sources.map((s) => `- ${s.source} (${s.kind}): ${s.ok ? 'ok' : `failed: ${s.error}`} · ${s.records} records · retrieved ${s.retrieved_at} · ${s.url}`));
  if (full && brief) lines.push('', `## Today's brief (${brief.date})`, ...(brief.headlines || []).map((h) => `- ${h.name} (${h.id}): input $${h.input_usd_per_1m}/1M, output $${h.output_usd_per_1m}/1M — ${h.source_url || ''}`));
  return lines.join('\n') + '\n';
}

export function openapi(f) {
  // API contract version (semver, bumped by hand on a breaking change). The data epoch is reported separately.
  const API_VERSION = '1.1.0';
  const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
  const json = { 'application/json': { schema: { type: 'object' } } };
  const body = (name) => ({ 'application/json': { schema: ref(name) } });
  const errors = { 400: { description: 'Invalid input', content: body('Error') }, 404: { description: 'Not found', content: body('Error') },
    429: { description: 'Rate or daily plan limit reached', content: body('Error') }, 503: { description: 'Ledger or storage unavailable', content: body('Error') } };
  const get = (summary, params = [], schema = null) => ({ get: { summary, parameters: params, responses: { 200: { description: 'OK', content: schema ? body(schema) : json }, ...errors } } });
  const q = (name, required = false, description = '') => ({ name, in: 'query', required, schema: { type: 'string' }, description });
  const p = (name, description = '') => ({ name, in: 'path', required: true, schema: { type: 'string' }, description });
  const paths = {
    '/api/v1/mcp': { post: { summary: 'MCP Streamable HTTP endpoint (JSON-RPC 2.0)', requestBody: { content: json }, responses: { 200: { description: 'JSON-RPC response', content: json } } }, ...get('Server card') },
    '/api/v1/ledger': get('Ledger summary and endpoints'),
    '/api/v1/ledger/facts': get('Live counts, sources and data epoch', [], 'Facts'),
    '/api/v1/ledger/search': get('Search all models', [q('q', true), q('vendor'), q('limit')]),
    '/api/v1/ledger/search-index': get('Compact index of every model for client-side search'),
    '/api/v1/ledger/model/{id}': get('Model document with priced atoms, evidence and history (any id format)', [p('id')], 'ModelLookup'),
    '/api/v1/ledger/radar': get('Vendor-first new model radar'),
    '/api/v1/ledger/provenance': get('Per-source timestamps (last polled, last rate change), vendor-page confirmation and stale-consensus flag for every model', [q('stale'), q('vendor'), q('q'), q('offset'), q('limit')]),
    '/api/v1/ledger/chain': get('Hash-chained, Ed25519-signed history of every published epoch (newest first) with a check of the newest links', [q('limit')]),
    '/api/v1/probes/badge': get('Embeddable SVG trust badge for one channel and model', [q('channel', true), q('model', true)]),
    '/api/v1/probes': get('Channel probes: tokenizer fingerprint, prompt-cache pass-through and hidden tokens per channel and model, with signed runs'),
    '/api/v1/network': get('Measured network: billed vs list, substitution, cache hits and provider error rates from opt-in meters'),
    '/api/v1/ledger/changes': get('Recent price changes'),
    '/api/v1/ledger/discrepancies': get('Open source disagreements'),
    '/api/v1/ledger/health': get('Per-source collection health'),
    '/api/v1/ledger/brief/{date}': get('Daily brief (omit date for latest)', [p('date')]),
    '/api/v1/ledger/pack': get('Signed ledger manifest (Merkle root + Ed25519)', [], 'PackManifest'),
    '/api/v1/ledger/pack/docs/{i}': get('Ledger documents shard', [p('i')]),
    '/api/v1/ledger/pack/leaves/{i}': get('Leaf hashes shard', [p('i')]),
  };
  for (const t of TOOL_DEFS) paths[`/api/v1/ledger/tool/${t.name}`] = { post: { summary: t.title, description: t.description, operationId: t.name,
    requestBody: { required: true, content: { 'application/json': { schema: t.inputSchema } } }, responses: { 200: { description: 'Tool result', content: body('ToolResult') }, ...errors },
    security: [{}, { license: [] }] } };
  const usd = { type: ['string', 'null'], description: 'Exact decimal USD as a string; null when unknown (never 0 for unknown).' };
  const atom = { type: 'object', required: ['dim', 'usd', 'status'], properties: { dim: { type: 'string' }, usd, tier: { type: ['object', 'null'] }, mod: { type: 'object' },
    status: { type: 'string', enum: ['VERIFIED', 'AUTHORITATIVE_SINGLE', 'CORROBORATED_SECONDARY', 'SECONDARY_SINGLE', 'NEEDS_REVIEW', 'CONFLICT', 'REJECTED'] },
    from: { type: 'string', format: 'date-time' }, to: { type: ['string', 'null'], format: 'date-time' },
    ev: { type: 'array', items: { type: 'object', properties: { src: { type: 'string' }, usd, url: { type: 'string' }, at: { type: 'string', format: 'date-time', description: 'Capture time of the source page (not the vendor effective date).' }, sha: { type: 'string' } } } } } };
  const schemas = {
    Error: { type: 'object', required: ['ok', 'error'], properties: { ok: { const: false }, error: { type: 'string', description: 'Stable machine-readable code, e.g. RATE_LIMITED, ADMIN_AUTH_REQUIRED, STORAGE_UNAVAILABLE.' }, status: { type: 'string' } } },
    Facts: { type: 'object', required: ['data_epoch', 'models_total', 'models_ledger_grade'], properties: { data_epoch: { type: 'string', format: 'date-time' }, models_total: { type: 'integer' },
      models_ledger_grade: { type: 'integer', description: 'Models with at least one channel priced from the vendor itself (VERIFIED or AUTHORITATIVE_SINGLE).' }, models_by_status: { type: 'object', additionalProperties: { type: 'integer' } },
      vendors: { type: 'integer' }, channels: { type: 'integer' }, sources_ok: { type: 'integer' }, sources_total: { type: 'integer' }, sources: { type: 'array', items: { type: 'object' } } } },
    PackManifest: { type: 'object', required: ['epoch', 'root', 'count'], properties: { epoch: { type: 'string', format: 'date-time' }, root: { type: 'string' }, count: { type: 'integer' }, alg: { const: 'Ed25519' },
      signature: { type: 'string' }, key_id: { type: 'string' }, public_jwk: { type: 'object' }, leaf_algorithm: { type: 'string' }, node_algorithm: { type: 'string' } } },
    PriceAtom: atom,
    ModelLookup: { type: 'object', properties: { resolution: { type: 'object', properties: { query: { type: 'string' }, resolved_id: { type: ['string', 'null'] }, confidence: { type: 'number' } } },
      model: { type: ['object', 'null'], properties: { id: { type: 'string' }, vendor: { type: 'string' }, name: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } }, context_window: { type: ['string', 'null'] },
        best_status: { type: 'string' }, channels: { type: 'object', additionalProperties: { type: 'object', properties: { status: { type: 'string' }, atoms: { type: 'array', items: ref('PriceAtom') } } } } } } } },
    ToolResult: { type: 'object', required: ['tool_executed', 'status'], properties: { tool_executed: { type: 'string' },
      status: { type: 'string', description: 'OK or a tool verdict, e.g. MATCH, ABOVE_RATE_CARD, BELOW_RATE_CARD, UNVERIFIED_RATE, TIER_UNVERIFIED, UNKNOWN_RATE, INDICATIVE_STALE, QUOTA_EXCEEDED.' },
      key_info: { type: 'object' }, expected_usd: usd, billed_usd: usd, variance_usd: usd }, additionalProperties: true },
  };
  return { openapi: '3.1.0', info: { title: 'Etuki LLM pricing ledger & FinOps API', version: API_VERSION, 'x-data-version': f?.data_epoch ?? null,
      description: 'All tools are available on every plan; plans set limits. Send a license key as Bearer token or X-Etuki-License. Errors use the Error schema; unknown prices are null, never 0.' },
    servers: [{ url: SITE }], components: { securitySchemes: { license: { type: 'http', scheme: 'bearer' } }, schemas }, paths };
}
