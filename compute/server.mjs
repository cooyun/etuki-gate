#!/usr/bin/env node
// Etuki compute node (gw-sg, Docker node:22-alpine). Runs any tool without the edge's CPU limit and streams progress.
//   GET  /health
//   POST /tool/:name[?stream=1]   body = JSON arguments            -> JSON, or NDJSON {type:progress|result}
//   POST /mcp                     body = one JSON-RPC tools/call   -> JSON, or SSE with notifications/progress
// Auth: Authorization: Bearer $LEDGER_COMPUTE_SECRET (a new secret; CRON_SECRET is not used).
import http from 'node:http';
import { createLedger, LIB } from './ledger-memory.mjs';

const PORT = Number(process.env.LEDGER_PORT || 8790);
const SECRET = String(process.env.LEDGER_COMPUTE_SECRET || '').trim();
if (SECRET.length < 32) { console.error('LEDGER_COMPUTE_SECRET (>= 32 chars) is required'); process.exit(1); }
const { toolResult, throttle, progressText } = await import(new URL('mcp-core.mjs', LIB).href);
const { TOOL_NAMES } = await import(new URL('tool-defs.mjs', LIB).href);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const L = await createLedger({ log });
const refresh = async () => { try { await L.load(); } catch (e) { log('ledger load failed:', e.message); } };
// Lean by default: the ledger is loaded on the first call and dropped after LEDGER_IDLE_MINUTES (20) without calls,
// so the idle process holds only a few tens of MB.
let lastUse = 0;
const IDLE_MS = Number(process.env.LEDGER_IDLE_MINUTES || 20) * 60e3;
setInterval(() => { if (L.state().models && Date.now() - lastUse > IDLE_MS) { L.unload(); log('ledger unloaded (idle)'); } else if (L.state().models) refresh(); }, 5 * 60e3).unref();

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
async function body(req, max = 64e6) { const parts = []; let n = 0; for await (const c of req) { n += c.length; if (n > max) throw Object.assign(new Error('TOO_LARGE'), { code: 413 }); parts.push(c); } return Buffer.concat(parts).toString('utf8'); }
const run = (name, args, plan, onProgress) => L.callTool(name, args, L.ctx({ plan, progress: onProgress })).catch((e) => ({ tool_executed: name, status: 'TOOL_ERROR', error: String(e?.message || e).slice(0, 300) }));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const path = url.pathname.replace(/^\/compute/, '');
  if (req.method === 'GET' && (path === '/health' || path === '/')) return send(res, 200, { status: L.state().models ? 'loaded' : 'idle', ...L.state() });
  if (req.method !== 'POST') return send(res, 404, { error: 'NOT_FOUND' });
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send(res, 401, { error: 'UNAUTHORIZED' });
  lastUse = Date.now();
  if (!L.state().models) await refresh();
  if (!L.state().models) return send(res, 503, { error: 'LEDGER_NOT_LOADED' });
  const plan = String(req.headers['x-etuki-plan'] || 'free');
  let text; try { text = await body(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
  const started = Date.now();
  const m = /^\/tool\/([a-z_]+)$/.exec(path);
  if (m) {
    if (!TOOL_NAMES.includes(m[1])) return send(res, 404, { error: 'UNKNOWN_TOOL' });
    let args; try { args = text ? JSON.parse(text) : {}; } catch { return send(res, 400, { error: 'BAD_JSON' }); }
    if (url.searchParams.get('stream') !== '1') return send(res, 200, await run(m[1], args, plan));
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const line = (o) => res.write(JSON.stringify(o) + '\n');
    const prog = throttle((p) => line({ type: 'progress', ...p }), 1000);
    line({ type: 'progress', phase: 'started', message: `Running ${m[1]} on the compute node` });
    const out = await run(m[1], args, plan, prog); prog.flush();
    line({ type: 'result', result: out }); res.end();
    return log('tool', m[1], plan, `${Date.now() - started}ms`, `${text.length}B`);
  }
  if (path === '/mcp') {
    let rpc; try { rpc = JSON.parse(text); } catch { return send(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    const name = String(rpc?.params?.name || ''), args = rpc?.params?.arguments || {}, token = rpc?.params?._meta?.progressToken;
    if (rpc?.method !== 'tools/call' || !TOOL_NAMES.includes(name)) return send(res, 200, { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32602, message: `Unknown tool: ${name}` } });
    const sse = token !== undefined && String(req.headers.accept || '').includes('text/event-stream');
    if (!sse) { const out = await run(name, args, plan); return send(res, 200, { jsonrpc: '2.0', id: rpc.id, result: toolResult(name, out) }); }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' });
    let n = 0; const ev = (o) => res.write(`event: message\ndata: ${JSON.stringify(o)}\n\n`);
    const prog = throttle((p) => ev({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: `[compute-node] ${progressText(p)}` } }), 1000);
    const out = await run(name, args, plan, prog); prog.flush();
    ev({ jsonrpc: '2.0', id: rpc.id, result: toolResult(name, out) }); res.end();
    return log('mcp', name, plan, `${Date.now() - started}ms`, `${text.length}B`);
  }
  send(res, 404, { error: 'NOT_FOUND' });
}).listen(PORT, '0.0.0.0', () => log(`etuki compute on :${PORT}`));
