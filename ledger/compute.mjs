// Where a tool call runs. Cloudflare's free plan gives each request about 10 ms of CPU, so:
//   1. small calls run on the edge;
//   2. large inputs and index-wide tools run on the compute node (gw-sg, free Oracle VM) and stream progress back —
//      waiting on a fetch costs the edge no CPU;
//   3. if the node is down or not configured, the call becomes a job on a GitHub Actions runner; the edge keeps the
//      client informed and returns the result, or returns a job id for get_compute_job.
//   4. only when neither exists does a large call fail, and it says how to run it locally instead.
// Variables (CRON_SECRET is never used here). GitHub-only, no server: LEDGER_COMPUTE_SECRET + GITHUB_DISPATCH_TOKEN
// (jobs run in cooyun/etuki-gate; override with GITHUB_REPO / GITHUB_REF). Optional node: LEDGER_COMPUTE_URL.
import { HEAVY_TOOLS } from './ledger-tools.mjs';
import { resolveTool } from './suites.mjs';

export const EDGE_ROWS = 400;          // audit/replay rows the edge prices itself
export const EDGE_BYTES = 200_000;     // request bodies above this are never parsed on the edge
export const JOB_MAX_BYTES = 25_000_000;
const CHUNK = 900_000;
const ROW_TOOLS = new Set(['attribute_team_spend_waste', 'route_replay_savings', 'finance_showback', 'bill_usage_counter_lint']);

export const nodeUrl = (env) => (env?.LEDGER_COMPUTE_URL ? String(env.LEDGER_COMPUTE_URL).replace(/\/$/, '') : null);
const nodeOk = (env) => !!(nodeUrl(env) && env?.LEDGER_COMPUTE_SECRET);
// Public repo: standard runners are free and unlimited. Inputs never enter the repo or its logs (see ops/compute/run-job.mjs).
// Set GITHUB_REPO=cooyun/etuki-v5-3d-flagship to run jobs in the private repo instead (counts against its minutes).
const ghRepo = (env) => env?.GITHUB_REPO || 'cooyun/etuki-gate';
const ghOk = (env) => !!(env?.GITHUB_DISPATCH_TOKEN && env?.LEDGER_COMPUTE_SECRET && env?.ETUKI_DB);
export const offloadConfigured = (env) => ({ compute_node: nodeOk(env), github_runner: ghOk(env) });

export function rowsOf(args) {
  const r = Array.isArray(args?.records) ? args.records.length : 0;
  const c = typeof args?.csv_text === 'string' ? (args.csv_text.match(/\n/g) || []).length : 0;
  return r + c;
}
const EDGE_ONLY = new Set(['get_model_identity', 'audit_prompt_cache_payload', 'detect_model_downgrade_and_substitution', 'get_compute_job']);
export const needsOffload = (name, args, bytes = 0) => { const t = resolveTool(name, args); return !EDGE_ONLY.has(t) && (bytes > EDGE_BYTES || (ROW_TOOLS.has(t) && rowsOf(args) > EDGE_ROWS) || HEAVY_TOOLS.has(t)); };
const mustOffload = (name, args, bytes = 0) => bytes > EDGE_BYTES || (ROW_TOOLS.has(resolveTool(name, args)) && rowsOf(args) > EDGE_ROWS);
export const quotaCost = (bytes) => Math.max(1, Math.ceil((bytes || 0) / 120_000));

// ---------- compute node ----------
async function readNdjson(res, onLine) {
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) onLine(JSON.parse(line)); }
    if (done) break;
  }
  if (buf.trim()) onLine(JSON.parse(buf));
}
/** @param {any} env @param {string} name @param {any} body @param {{ plan?: string, onProgress?: (p: any) => void }} [opts] */
export async function runOnNode(env, name, body, { plan = 'free', onProgress } = {}) {
  const res = await fetch(`${nodeUrl(env)}/tool/${encodeURIComponent(name)}?stream=1`, { method: 'POST',
    headers: { authorization: `Bearer ${env.LEDGER_COMPUTE_SECRET}`, 'content-type': 'application/json', 'x-etuki-plan': plan }, body });
  if (!res.ok || !res.body) throw new Error(`compute node HTTP ${res.status}`);
  let result = null;
  await readNdjson(res, (m) => { if (m.type === 'progress') onProgress?.({ ...m, where: 'compute-node' }); else if (m.type === 'result') result = m.result; });
  if (!result) throw new Error('compute node returned no result');
  return { ...result, computed_on: 'compute-node' };
}

// ---------- GitHub runner jobs (state in D1; input deleted after the run; results kept 24 h) ----------
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha(s) { const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); return [...d].map((b) => b.toString(16).padStart(2, '0')).join(''); }
async function schema(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS compute_jobs (id TEXT PRIMARY KEY, token_sha TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, plan TEXT, rpc_id TEXT, status TEXT NOT NULL, progress TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS compute_job_chunks (id TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, kind, seq))'),
  ]);
}
async function putChunks(db, id, kind, bytes) {
  const stmts = [];
  for (let s = 0, k = 0; s < bytes.byteLength; s += CHUNK, k++) stmts.push(db.prepare('INSERT INTO compute_job_chunks (id, kind, seq, data) VALUES (?1, ?2, ?3, ?4)').bind(id, kind, k, bytes.slice(s, s + CHUNK)));
  if (stmts.length) await db.batch(stmts);
}
export async function readChunks(db, id, kind) {
  const r = await db.prepare('SELECT data FROM compute_job_chunks WHERE id = ?1 AND kind = ?2 ORDER BY seq').bind(id, kind).all();
  const parts = (r.results || []).map((x) => new Uint8Array(x.data)); const n = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.byteLength; } return out;
}
/** kind: 'tool' (body = JSON args) or 'mcp' (body = raw JSON-RPC request). Returns { id, token }. */
/** @param {any} env @param {{ kind: string, tool?: string | null, plan?: string, rpcId?: string | null, body: any }} job */
export async function queueJob(env, { kind, tool = null, plan = 'free', rpcId = null, body }) {
  const db = env.ETUKI_DB; await schema(db);
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
  if (bytes.byteLength > JOB_MAX_BYTES) throw Object.assign(new Error('JOB_TOO_LARGE'), { code: 'JOB_TOO_LARGE' });
  const id = hex(16), token = hex(16), now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM compute_job_chunks WHERE id IN (SELECT id FROM compute_jobs WHERE updated_at < ?1)").bind(now - 86400e3),
    db.prepare('DELETE FROM compute_jobs WHERE updated_at < ?1').bind(now - 86400e3),
    db.prepare('INSERT INTO compute_jobs (id, token_sha, kind, tool, plan, rpc_id, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)').bind(id, await sha(token), kind, tool, plan, rpcId, 'queued', now),
  ]);
  await putChunks(db, id, 'in', bytes);
  const r = await fetch(`https://api.github.com/repos/${ghRepo(env)}/actions/workflows/compute-job.yml/dispatches`, { method: 'POST',
    headers: { authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'etuki-compute', 'content-type': 'application/json' },
    body: JSON.stringify({ ref: env.GITHUB_REF || 'main', inputs: { job_id: id } }) });
  if (r.status !== 204) { await db.prepare("UPDATE compute_jobs SET status='failed', error=?2, updated_at=?3 WHERE id=?1").bind(id, `dispatch HTTP ${r.status}`, Date.now()).run(); throw new Error(`GitHub dispatch HTTP ${r.status}`); }
  return { id, token };
}
/** For get_compute_job: status while running, the parsed result once done. */
export async function jobLookup(env, id, token) {
  if (!env?.ETUKI_DB) return { tool_executed: 'get_compute_job', status: 'JOBS_NOT_CONFIGURED' };
  const row = await jobRow(env, id).catch(() => null);
  if (!row || !(await jobAuthorized(row, token))) return { tool_executed: 'get_compute_job', status: 'JOB_NOT_FOUND' };
  const head = { tool_executed: 'get_compute_job', job_id: id, job_status: row.status, tool: row.tool, progress: row.progress ? JSON.parse(row.progress) : null, error: row.error || null };
  if (row.status !== 'done') return { ...head, status: row.status === 'failed' ? 'JOB_FAILED' : 'RUNNING' };
  const raw = new TextDecoder().decode(await readChunks(env.ETUKI_DB, id, 'out'));
  return { ...head, status: 'DONE', result: JSON.parse(raw) };
}
export async function jobRow(env, id) {
  return env.ETUKI_DB.prepare('SELECT id, token_sha, kind, tool, plan, rpc_id, status, progress, error, created_at, updated_at FROM compute_jobs WHERE id = ?1').bind(String(id)).first();
}
export async function jobAuthorized(row, token) { return !!row && typeof token === 'string' && token.length === 32 && (await sha(token)) === row.token_sha; }
/** Poll a queued job (bounded: D1 allows ~50 queries per request on the free plan). Returns the raw result text or null. */
/** @param {any} env @param {string} id @param {{ onProgress?: (p: any) => void, maxPolls?: number, maxMs?: number }} [opts] */
export async function waitJob(env, id, { onProgress, maxPolls = 30, maxMs = 240_000 } = {}) {
  const start = Date.now(); let delay = 2000, lastProg = null;
  for (let i = 0; i < maxPolls && Date.now() - start < maxMs; i++) {
    await new Promise((r) => setTimeout(r, delay)); delay = Math.min(10_000, Math.round(delay * 1.4));
    const row = await jobRow(env, id).catch(() => null); if (!row) return null;
    if (row.progress && row.progress !== lastProg) { lastProg = row.progress; try { onProgress?.({ ...JSON.parse(row.progress), where: 'github-runner' }); } catch {} }
    if (row.status === 'queued') onProgress?.({ phase: 'queued', message: 'Waiting for a GitHub runner', where: 'github-runner' });
    if (row.status === 'done') return new TextDecoder().decode(await readChunks(env.ETUKI_DB, id, 'out'));
    if (row.status === 'failed') throw new Error(row.error || 'job failed');
  }
  return null;
}

/**
 * Run a parsed tool call wherever it fits. edgeRun: () => Promise<result> runs it on the edge.
 * Returns the tool result, or { status: 'QUEUED', job_id, job_token } when a GitHub job is still running.
 */
/** @param {any} env @param {string} name @param {any} args @param {{ plan?: string, onProgress?: (p: any) => void, bytes?: number, edgeRun: () => Promise<any>, wait?: boolean }} opts @returns {Promise<any>} */
export async function executeTool(env, name, args, { plan = 'free', onProgress, bytes = 0, edgeRun, wait = !!onProgress }) {
  if (!needsOffload(name, args, bytes)) return edgeRun();
  const body = JSON.stringify(args ?? {});
  if (nodeOk(env)) {
    try { return await runOnNode(env, name, body, { plan, onProgress }); }
    catch (e) { onProgress?.({ phase: 'fallback', message: `Compute node unavailable (${String(e?.message || e).slice(0, 80)})` }); }
  }
  if (!mustOffload(name, args, bytes)) return edgeRun(); // heavy-but-small: the edge can still do it
  if (ghOk(env)) {
    const job = await queueJob(env, { kind: 'tool', tool: name, plan, body });
    onProgress?.({ phase: 'queued', message: 'Queued on a GitHub runner', where: 'github-runner' });
    const raw = wait ? await waitJob(env, job.id, { onProgress }) : null;
    if (raw) { const r = JSON.parse(raw); return { ...r, computed_on: 'github-runner' }; }
    return queuedOut(name, job);
  }
  return tooLarge(name, args, bytes);
}
export const queuedOut = (name, job) => ({ tool_executed: name, status: 'QUEUED', job_id: job.id, job_token: job.token,
  poll: { mcp_tool: 'get_compute_job', rest: `https://www.etuki.com/api/v1/jobs/${job.id}?token=${job.token}` }, note: 'Running on a GitHub runner; results stay available for 24 hours.' });
export const tooLarge = (name, args, bytes) => ({ tool_executed: name, status: 'TOO_LARGE_FOR_EDGE', rows: rowsOf(args), bytes,
  note: 'This call needs the compute node or a GitHub runner, and neither is configured. Run it locally with no limit: open https://www.etuki.com/audit/team (in-browser) or `npx -y etuki-finops-mcp`.' });

// ---------- oversized MCP bodies: never parsed on the edge ----------
function scanRpc(bytes) {
  const dec = new TextDecoder(); const head = dec.decode(bytes.slice(0, 4096)), tail = dec.decode(bytes.slice(Math.max(0, bytes.byteLength - 4096)));
  const pick = (re) => re.exec(head)?.[1] ?? re.exec(tail)?.[1] ?? null;
  return { id: pick(/"id"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+)/), name: pick(/"name"\s*:\s*"([a-z_]+)"/), progressToken: pick(/"progressToken"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+)/),
    isCall: /"method"\s*:\s*"tools\/call"/.test(head) || /"method"\s*:\s*"tools\/call"/.test(tail) };
}
/** @param {any} env @param {Request} req @param {{ plan: string, headers: Record<string, string>, consumeQuota: (n: number) => Promise<any> }} opts */
export async function offloadMcp(env, req, { plan, headers, consumeQuota }) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  const q = await consumeQuota(quotaCost(bytes.byteLength));
  const rpc = scanRpc(bytes);
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...headers, 'content-type': 'application/json' } });
  const err = (code, message, data) => json({ jsonrpc: '2.0', id: rpc.id ? JSON.parse(rpc.id) : null, error: { code, message, data } }, 200);
  if (!q.allowed) return err(-32000, 'QUOTA_EXCEEDED', { plan, limit_per_day: q.limit, upgrade: 'https://www.etuki.com/pricing', local_alternative: 'npx -y etuki-finops-mcp' });
  if (!rpc.isCall || !rpc.id) return err(-32600, 'Large requests must be a single tools/call with an id.');
  if (nodeOk(env)) {
    try {
      const r = await fetch(`${nodeUrl(env)}/mcp`, { method: 'POST', body: bytes, headers: { authorization: `Bearer ${env.LEDGER_COMPUTE_SECRET}`, 'content-type': 'application/json',
        accept: req.headers.get('accept') || 'application/json', 'x-etuki-plan': plan } });
      if (r.ok && r.body) return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-cache, no-transform' } });
    } catch { /* fall through to a GitHub job */ }
  }
  if (!ghOk(env)) return err(-32001, 'TOO_LARGE_FOR_EDGE', tooLarge(rpc.name, {}, bytes.byteLength));
  let job; try { job = await queueJob(env, { kind: 'mcp', tool: rpc.name, plan, rpcId: rpc.id, body: bytes }); } catch (e) { return err(-32001, String(e?.message || e)); }
  const sse = rpc.progressToken && (req.headers.get('accept') || '').includes('text/event-stream');
  if (!sse) return json({ jsonrpc: '2.0', id: JSON.parse(rpc.id), result: { content: [{ type: 'text', text: `Queued on a GitHub runner. Call get_compute_job with job_id ${job.id} and token ${job.token}.` }], structuredContent: queuedOut(rpc.name, job), isError: false } });
  const enc = new TextEncoder();
  const stream = new ReadableStream({ async start(ctl) {
    const send = (s) => ctl.enqueue(enc.encode(`event: message\ndata: ${s}\n\n`)); let n = 0;
    const prog = (p) => send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: JSON.parse(rpc.progressToken), progress: ++n, message: `${p.where ? `[${p.where}] ` : ''}${p.message || p.phase || ''}${p.total ? ` ${p.done}/${p.total}` : ''}` } }));
    try {
      prog({ phase: 'queued', message: 'Queued on a GitHub runner' });
      const raw = await waitJob(env, job.id, { onProgress: prog });
      send(raw ? `{"jsonrpc":"2.0","id":${rpc.id},"result":${raw}}` : JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(rpc.id), result: { content: [{ type: 'text', text: `Still running. Call get_compute_job with job_id ${job.id} and token ${job.token}.` }], structuredContent: queuedOut(rpc.name, job), isError: false } }));
    } catch (e) { send(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(rpc.id), error: { code: -32603, message: String(e?.message || e) } })); }
    ctl.close();
  } });
  return new Response(stream, { headers: { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' } });
}
