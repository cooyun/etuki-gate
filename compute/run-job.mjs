#!/usr/bin/env node
// GitHub Actions job runner (compute-job.yml). Fetches one queued job from www.etuki.com, runs it, posts the result back.
// The repository may be public, so the log must never contain anything about the job: no id, tool, sizes, inputs,
// results, error messages or stack traces. Only "ok"/"failed" and the duration are printed. Errors go to the edge only.
const quiet = (code) => { process.stdout.write(code ? 'failed\n' : 'ok\n'); process.exit(code); };
process.on('uncaughtException', () => quiet(1));
process.on('unhandledRejection', () => quiet(1));
console.log = console.info = console.warn = console.error = console.debug = () => {};

const t0 = Date.now();
const BASE = (process.env.ETUKI_BASE || 'https://www.etuki.com').replace(/\/$/, '');
const SECRET = String(process.env.LEDGER_COMPUTE_SECRET || ''), ID = String(process.env.JOB_ID || '');
if (!SECRET || !/^[a-f0-9]{32}$/.test(ID)) quiet(1);
const auth = { authorization: `Bearer ${SECRET}` };
const post = (path, body) => fetch(`${BASE}/api/v1/jobs/${ID}/${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body });
const fail = async (msg) => { await post('fail', JSON.stringify({ error: String(msg).slice(0, 300) })).catch(() => {}); quiet(1); };

try {
  const { createLedger, LIB } = await import('./ledger-memory.mjs');
  const { toolResult, throttle, progressText } = await import(new URL('mcp-core.mjs', LIB).href);
  const r = await fetch(`${BASE}/api/v1/jobs/${ID}/input`, { headers: auth });
  if (!r.ok) await fail(`input HTTP ${r.status}`);
  const kind = r.headers.get('x-job-kind'), plan = r.headers.get('x-job-plan') || 'free', text = await r.text();
  const L = await createLedger();
  try { await L.load(); } catch (e) { await fail(e?.message || 'ledger load failed'); }
  const prog = throttle((p) => post('progress', JSON.stringify({ phase: p.phase, done: p.done, total: p.total, message: progressText(p),
    partial: p.partial ? { priced: p.partial.priced, findings: p.partial.findings, recoverable_usd: p.partial.recoverable_usd } : undefined })).catch(() => {}), 3000);
  await post('progress', JSON.stringify({ phase: 'started', message: 'Running on a GitHub runner' })).catch(() => {});
  let name, args;
  try {
    if (kind === 'mcp') { const rpc = JSON.parse(text); name = rpc.params?.name; args = rpc.params?.arguments || {}; }
    else { name = r.headers.get('x-job-tool'); args = JSON.parse(text || '{}'); }
  } catch { await fail('bad input'); }
  const out = await L.callTool(name, args, L.ctx({ plan, progress: prog })).catch((e) => ({ tool_executed: name, status: 'TOOL_ERROR', error: String(e?.message || e).slice(0, 300) }));
  prog.flush();
  const w = await post('result', JSON.stringify(kind === 'mcp' ? toolResult(name, out) : out));
  if (!w.ok) await fail(`result HTTP ${w.status}`);
  process.stdout.write(`ok ${Math.round((Date.now() - t0) / 1000)}s\n`);
  process.exit(0);
} catch { await fail('runner error'); }
