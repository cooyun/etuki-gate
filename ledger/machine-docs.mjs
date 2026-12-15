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
    '',
    `## MCP tools (${TOOL_DEFS.length}, available on every plan)`,
    ...TOOL_DEFS.map((t) => `- ${t.name}: ${t.title}${full ? ` — ${t.description}` : ''}`),
    '',
    '## Plans (limits differ; tools do not)',
    ...PLANS.map((p) => `- ${p.name}: $${p.price.monthly}/mo${p.price.yearly ? ` or $${p.price.yearly}/yr` : ''}, ${p.limits.hosted_calls_per_day ?? 'unlimited'} hosted calls/day`),
    '',
    '## Verify',
    `- Signed ledger manifest (Merkle root, Ed25519): ${SITE}/api/v1/ledger/pack`,
    `- Per-model leaf hashes: ${SITE}/api/v1/ledger/pack/leaves/0`,
    `- Source health: ${SITE}/api/v1/ledger/health`,
  ];
  if (full && f?.sources) lines.push('', '## Sources', ...f.sources.map((s) => `- ${s.source} (${s.kind}): ${s.ok ? 'ok' : `failed: ${s.error}`} · ${s.records} records · retrieved ${s.retrieved_at} · ${s.url}`));
  if (full && brief) lines.push('', `## Today's brief (${brief.date})`, ...(brief.headlines || []).map((h) => `- ${h.name} (${h.id}): input $${h.input_usd_per_1m}/1M, output $${h.output_usd_per_1m}/1M — ${h.source_url || ''}`));
  return lines.join('\n') + '\n';
}

export function openapi(f) {
  const json = { 'application/json': { schema: { type: 'object' } } };
  const get = (summary, params = []) => ({ get: { summary, parameters: params, responses: { 200: { description: 'OK', content: json } } } });
  const q = (name, required = false, description = '') => ({ name, in: 'query', required, schema: { type: 'string' }, description });
  const p = (name, description = '') => ({ name, in: 'path', required: true, schema: { type: 'string' }, description });
  const paths = {
    '/api/v1/mcp': { post: { summary: 'MCP Streamable HTTP endpoint (JSON-RPC 2.0)', requestBody: { content: json }, responses: { 200: { description: 'JSON-RPC response', content: json } } }, ...get('Server card') },
    '/api/v1/ledger': get('Ledger summary and endpoints'),
    '/api/v1/ledger/facts': get('Live counts, sources and data epoch'),
    '/api/v1/ledger/search': get('Search all models', [q('q', true), q('vendor'), q('limit')]),
    '/api/v1/ledger/search-index': get('Compact index of every model for client-side search'),
    '/api/v1/ledger/model/{id}': get('Model document with priced atoms, evidence and history (any id format)', [p('id')]),
    '/api/v1/ledger/radar': get('Vendor-first new model radar'),
    '/api/v1/ledger/changes': get('Recent price changes'),
    '/api/v1/ledger/discrepancies': get('Open source disagreements'),
    '/api/v1/ledger/health': get('Per-source collection health'),
    '/api/v1/ledger/brief/{date}': get('Daily brief (omit date for latest)', [p('date')]),
    '/api/v1/ledger/pack': get('Signed ledger manifest (Merkle root + Ed25519)'),
    '/api/v1/ledger/pack/docs/{i}': get('Ledger documents shard', [p('i')]),
    '/api/v1/ledger/pack/leaves/{i}': get('Leaf hashes shard', [p('i')]),
  };
  for (const t of TOOL_DEFS) paths[`/api/v1/ledger/tool/${t.name}`] = { post: { summary: t.title, description: t.description, operationId: t.name,
    requestBody: { required: true, content: { 'application/json': { schema: t.inputSchema } } }, responses: { 200: { description: 'Tool result', content: json }, 429: { description: 'Daily plan quota exceeded' } },
    security: [{}, { license: [] }] } };
  return { openapi: '3.1.0', info: { title: 'Etuki LLM pricing ledger & FinOps API', version: f?.data_epoch ? `ledger-${f.data_epoch}` : 'ledger', description: 'All tools are available on every plan; plans set limits. Send a license key as Bearer token or X-Etuki-License.' },
    servers: [{ url: SITE }], components: { securitySchemes: { license: { type: 'http', scheme: 'bearer' } } }, paths };
}
