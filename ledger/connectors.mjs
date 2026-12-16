// Read-only usage connectors. They turn a provider's own usage/cost reporting into the rows the team audit prices.
// Run on the customer's machine or CI only: admin keys are read from the environment, sent only to the provider,
// and never to Etuki. Only model names are looked up on the public ledger.
//
//   anthropic  GET https://api.anthropic.com/v1/organizations/usage_report/messages   (Admin key sk-ant-admin…)
//              GET https://api.anthropic.com/v1/organizations/cost_report
//   openai     GET https://api.openai.com/v1/organization/usage/completions           (Admin key)
//              GET https://api.openai.com/v1/organization/costs
//   litellm    GET <proxy>/spend/logs (or a spend-log export file)
//   file       any CSV / JSONL / JSON export (Claude Code, Codex, gateway logs)
//
// Each connector returns { rows, cost_rows, notes }: rows are usage buckets {timestamp, model, input_tokens, ...,
// requests, team, project, key, endpoint, billed_usd?}; cost_rows are the provider's own billed amounts per day.
import { readFile } from 'node:fs/promises';

const DAY = 86400e3;
const iso = (t) => new Date(t).toISOString();
const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);

async function getAll(fetchImpl, url, headers, pick, { maxPages = 60 } = {}) {
  const out = []; let next = url;
  for (let i = 0; next && i < maxPages; i++) {
    const r = await fetchImpl(next, { headers });
    if (!r.ok) { const body = await r.text().catch(() => ''); throw Object.assign(new Error(`${new URL(next).host} HTTP ${r.status}`), { status: r.status, code: (/"type"\s*:\s*"([a-z_]+)"/.exec(body) || [])[1] || null }); }
    const j = await r.json();
    out.push(...pick(j));
    const token = j.next_page || j.next_page_token || (j.has_more && j.next_page) || null;
    if (!token) break;
    const u = new URL(url); u.searchParams.set('page', token); next = u.toString();
  }
  return out;
}

/** Anthropic Admin API: usage buckets grouped by model, api key and workspace. */
export async function pullAnthropic({ key, days = 1, fetchImpl = fetch, now = Date.now(), bucket = '1h' }) {
  if (!key) throw new Error('ANTHROPIC_ADMIN_KEY is not set (Admin API key, sk-ant-admin…)');
  const h = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  const start = iso(now - days * DAY), end = iso(now);
  const u = new URL('https://api.anthropic.com/v1/organizations/usage_report/messages');
  u.searchParams.set('starting_at', start); u.searchParams.set('ending_at', end); u.searchParams.set('bucket_width', bucket);
  for (const g of ['model', 'api_key_id', 'workspace_id', 'service_tier']) u.searchParams.append('group_by[]', g);
  const buckets = await getAll(fetchImpl, u.toString(), h, (j) => j.data || []);
  const rows = [];
  for (const b of buckets) for (const r of b.results || []) {
    const cc = r.cache_creation || {};
    rows.push({ timestamp: b.starting_at, model: r.model ? `anthropic/${r.model}` : null, team: r.workspace_id || 'default', key: r.api_key_id || null, endpoint: r.service_tier || null,
      input_tokens: n(r.uncached_input_tokens), cache_read_tokens: n(r.cache_read_input_tokens), cache_write_5m_tokens: n(cc.ephemeral_5m_input_tokens), cache_write_1h_tokens: n(cc.ephemeral_1h_input_tokens),
      cache_write_tokens: n(cc.ephemeral_5m_input_tokens) + n(cc.ephemeral_1h_input_tokens), output_tokens: n(r.output_tokens), input_includes_cache: false, channel: 'vendor:anthropic', source: 'anthropic_usage_report' });
  }
  let cost_rows = [];
  try {
    const c = new URL('https://api.anthropic.com/v1/organizations/cost_report'); c.searchParams.set('starting_at', start); c.searchParams.set('ending_at', end);
    c.searchParams.append('group_by[]', 'workspace_id'); c.searchParams.append('group_by[]', 'description');
    const cb = await getAll(fetchImpl, c.toString(), h, (j) => j.data || []);
    for (const b of cb) for (const r of b.results || []) cost_rows.push({ date: b.starting_at, team: r.workspace_id || 'default', description: r.description || null, billed_usd: String(Number(r.amount ?? 0) / (r.currency === 'USD' && Number.isInteger(r.amount) ? 100 : 1)) });
  } catch (e) { cost_rows = []; }
  return { rows, cost_rows, notes: [`anthropic: ${rows.length} usage buckets ${start} → ${end}`] };
}

/** OpenAI Admin API: completions usage grouped by model, project and api key; costs per day. */
export async function pullOpenAI({ key, days = 1, fetchImpl = fetch, now = Date.now(), bucket = '1h' }) {
  if (!key) throw new Error('OPENAI_ADMIN_KEY is not set (organization Admin key)');
  const h = { authorization: `Bearer ${key}` };
  const start = Math.floor((now - days * DAY) / 1000), end = Math.floor(now / 1000);
  const u = new URL('https://api.openai.com/v1/organization/usage/completions');
  u.searchParams.set('start_time', String(start)); u.searchParams.set('end_time', String(end)); u.searchParams.set('bucket_width', bucket); u.searchParams.set('limit', bucket === '1h' ? '168' : '31');
  for (const g of ['model', 'project_id', 'api_key_id', 'batch']) u.searchParams.append('group_by', g);
  const buckets = await getAll(fetchImpl, u.toString(), h, (j) => j.data || []);
  const rows = [];
  for (const b of buckets) for (const r of b.results || []) {
    rows.push({ timestamp: iso(n(b.start_time) * 1000), model: r.model ? `openai/${r.model}` : null, team: r.project_id || 'default', key: r.api_key_id || null, endpoint: r.batch ? 'batch' : null,
      prompt_tokens: n(r.input_tokens), cache_read_tokens: n(r.input_cached_tokens), cache_write_tokens: 0, output_tokens: n(r.output_tokens), requests: n(r.num_model_requests),
      input_includes_cache: true, batch: !!r.batch, channel: 'vendor:openai', source: 'openai_usage_completions' });
  }
  let cost_rows = [];
  try {
    const c = new URL('https://api.openai.com/v1/organization/costs'); c.searchParams.set('start_time', String(start)); c.searchParams.set('end_time', String(end)); c.searchParams.append('group_by', 'project_id'); c.searchParams.append('group_by', 'line_item');
    const cb = await getAll(fetchImpl, c.toString(), h, (j) => j.data || []);
    for (const b of cb) for (const r of b.results || []) cost_rows.push({ date: iso(n(b.start_time) * 1000), team: r.project_id || 'default', description: r.line_item || null, billed_usd: String(r.amount?.value ?? 0) });
  } catch { cost_rows = []; }
  return { rows, cost_rows, notes: [`openai: ${rows.length} usage buckets`] };
}

/** LiteLLM proxy spend logs (one row per request). */
export async function pullLiteLLM({ url, key, days = 1, fetchImpl = fetch, now = Date.now() }) {
  if (!url) throw new Error('LITELLM_URL is not set');
  const u = new URL(url.replace(/\/$/, '') + '/spend/logs'); u.searchParams.set('start_date', iso(now - days * DAY).slice(0, 10)); u.searchParams.set('end_date', iso(now).slice(0, 10));
  const r = await fetchImpl(u, { headers: key ? { authorization: `Bearer ${key}` } : {} });
  if (!r.ok) throw new Error(`litellm HTTP ${r.status}`);
  const j = await r.json(); const list = Array.isArray(j) ? j : j.data || [];
  const rows = list.map((x) => ({ timestamp: x.startTime || x.start_time, model: x.model, team: x.team_id || x.metadata?.user_api_key_team_alias || 'default', key: x.api_key || x.metadata?.user_api_key_alias || null,
    endpoint: x.metadata?.tags?.[0] || x.call_type || null, prompt_tokens: n(x.prompt_tokens), cache_read_tokens: n(x.metadata?.usage_object?.prompt_tokens_details?.cached_tokens ?? x.cache_read_input_tokens),
    cache_write_tokens: n(x.metadata?.usage_object?.cache_creation_input_tokens ?? 0), output_tokens: n(x.completion_tokens), billed_usd: x.spend != null ? String(x.spend) : undefined,
    input_includes_cache: true, status: x.status === 'failure' ? 500 : 200, source: 'litellm_spend_logs' }));
  return { rows, cost_rows: [], notes: [`litellm: ${rows.length} requests`] };
}

export async function pullFile({ path }) {
  const { parseExport } = await import('./audit.mjs');
  const rows = parseExport(await readFile(path, 'utf8'));
  return { rows, cost_rows: [], notes: [`file: ${rows.length} rows from ${path}`] };
}

/** Bucketed usage counts as one row per bucket; repeat a bucket's usage `requests` times only for ratios, never for money. */
export function expandForAudit(rows) {
  return rows.filter((r) => r.model).map((r) => ({ ...r }));
}

export const CONNECTORS = { anthropic: pullAnthropic, openai: pullOpenAI, litellm: pullLiteLLM, file: pullFile };
export async function pull(source, opts) {
  const f = CONNECTORS[source]; if (!f) throw new Error(`unknown source ${source} (use ${Object.keys(CONNECTORS).join(', ')})`);
  return f(opts);
}
