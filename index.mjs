#!/usr/bin/env node
// etuki-finops-mcp — local stdio MCP server. All 13 tools run on this machine against a signed copy of the
// Etuki ledger; usage data and prompts never leave the machine. The ledger copy is refreshed every few hours.
import readline from 'node:readline';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFS } from './ledger/tool-defs.mjs';
import { callTool, FAILED_STATUSES } from './ledger/tools.mjs';
import { resolveModel } from './ledger/resolve.mjs';
import { indexEntry, radar } from './ledger/consolidate.mjs';
import { planById } from './ledger/plans.mjs';
import { leafHash, merkleRoot, verifyManifest } from './ledger/sign.mjs';
import { readStdioIdentity } from './model-identity.mjs';
import { analyzeSameModelCache } from './same-model-cache.mjs';
import { selectRateCard } from './financial-meter.mjs';

const BASE = (process.env.ETUKI_BASE || 'https://www.etuki.com').replace(/\/$/, '');
const CACHE = process.env.ETUKI_LEDGER_CACHE || join(homedir(), '.etuki', 'ledger.json');
const MAX_AGE_H = Number(process.env.ETUKI_LEDGER_MAX_AGE_HOURS || 6);
const PIN = process.env.ETUKI_LEDGER_KEY_ID || null; // optional: pin the signing key id
const here = dirname(fileURLToPath(import.meta.url));
let pkg = { version: '0.0.0-local' }; // the in-repo copy has no package.json; the npm package does
try { pkg = JSON.parse(await readFile(join(here, 'package.json'), 'utf8')); } catch {}
const err = (...a) => process.stderr.write(a.join(' ') + '\n');

let ext = {};
try { ext.auditPromptCachePayload = (await import('./prompt-cache-surgeon.mjs')).auditPromptCachePayload; } catch {}


async function getJson(path) { const r = await fetch(BASE + path, { headers: { 'user-agent': `etuki-finops-mcp/${pkg.version}` } }); if (!r.ok) throw new Error(`${path} HTTP ${r.status}`); return r.json(); }

async function download() {
  if (process.env.ETUKI_OFFLINE === '1') throw new Error('ETUKI_OFFLINE=1: ledger download disabled');
  const manifest = await getJson('/api/v1/ledger/pack');
  const meta = await getJson('/api/v1/ledger/pack/docs');
  const docs = [];
  for (let i = 0; i < (meta.parts || 0); i++) docs.push(...await getJson(`/api/v1/ledger/pack/docs/${i}`));
  docs.sort((a, b) => (a.id < b.id ? -1 : 1));
  const root = await merkleRoot(await Promise.all(docs.map(leafHash)));
  if (root !== manifest.root || docs.length !== manifest.count) throw new Error('LEDGER_ROOT_MISMATCH: downloaded documents do not match the published Merkle root');
  let signature = 'UNSIGNED';
  if (!manifest.signature) {
    // The published ledger is always Ed25519-signed. An unsigned manifest means a proxy,
    // mirror or tampered response: refuse it unless the user explicitly opts in.
    if (process.env.ETUKI_ALLOW_UNSIGNED_LEDGER !== '1') throw new Error('LEDGER_UNSIGNED: manifest has no signature (set ETUKI_ALLOW_UNSIGNED_LEDGER=1 only for a trusted local mirror)');
    process.stderr.write('[etuki-finops-mcp] WARNING: using an UNSIGNED ledger (ETUKI_ALLOW_UNSIGNED_LEDGER=1)\n');
  } else {
    if (!(await verifyManifest(manifest))) throw new Error('LEDGER_SIGNATURE_INVALID');
    if (PIN && manifest.key_id !== PIN) throw new Error(`LEDGER_KEY_NOT_PINNED: ${manifest.key_id}`);
    signature = `Ed25519 ${manifest.key_id}`;
  }
  const radarRows = await getJson('/api/v1/ledger/radar').catch(() => []);
  const facts = await getJson('/api/v1/ledger/facts').catch(() => null);
  const pack = { fetched_at: new Date().toISOString(), manifest, signature, docs, radar: radarRows, facts };
  await mkdir(dirname(CACHE), { recursive: true }); await writeFile(CACHE, JSON.stringify(pack));
  return pack;
}

let state = null;
async function ledger() {
  if (state && Date.now() - Date.parse(state.pack.fetched_at) < MAX_AGE_H * 3600e3) return state;
  let pack = null;
  try { pack = JSON.parse(await readFile(CACHE, 'utf8')); } catch {}
  if (!pack || Date.now() - Date.parse(pack.fetched_at) > MAX_AGE_H * 3600e3) {
    try { pack = await download(); err(`etuki: ledger ${pack.manifest.epoch} verified (${pack.signature}), ${pack.docs.length} models`); }
    catch (e) { err('etuki: ledger refresh failed:', e.message); if (!pack) throw e; err('etuki: using cached ledger from', pack.fetched_at); }
  }
  const models = Object.fromEntries(pack.docs.map((d) => [d.id, d]));
  const index = pack.docs.map(indexEntry);
  state = { pack, models, index, radar: pack.radar?.length ? pack.radar : radar(models, new Date().toISOString(), 45) };
  return state;
}

function ctx(s) {
  const p = planById('enterprise'); // local execution is not metered
  return { now: Date.now(), plan: { id: 'local', limits: { ...p.limits, rows_per_call: null } }, ext,
    getModel: async (q) => { const r = resolveModel(q, s.index); return { query: q, doc: r.match ? s.models[r.match.id] : null, confidence: r.confidence, method: r.confidence === 1 ? 'alias' : 'fuzzy', candidates: r.candidates }; },
    index: async () => s.index, radar: async () => s.radar, facts: async () => s.pack.facts };
}

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const sendResult = (id, result, isError = false) => out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError } });
let snapshotCache = null;
async function packagedSnapshot() {
  if (!snapshotCache) { try { snapshotCache = JSON.parse(await readFile(join(here, 'data', 'official-ga-rate-cards.json'), 'utf8')); } catch { snapshotCache = { models: [] }; } }
  return snapshotCache;
}
async function handle(msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return;
  try {
    if (method === 'initialize') return out({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'etuki-finops-mcp', version: pkg.version }, instructions: 'All tools run locally on a signed copy of the Etuki ledger. Unknown rates are null, never $0.' } });
    if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFS } });
    if (method === 'tools/call') {
      const name = params?.name, args = params?.arguments || {};
      // Model identity needs no prices: operator-configured, opt-in private read only (never from tool arguments).
      if (name === 'get_model_identity') return sendResult(id, { ...(await readStdioIdentity(args, process.env)), computed_on: 'local' });
      let s;
      try { s = await ledger(); }
      catch (e) {
        // No signed ledger reachable (offline, first run without network): same-model cache math falls back to the
        // packaged snapshot, labelled as such. Every other tool reports the missing ledger instead of guessing.
        if (name !== 'analyze_same_model_cache') throw e;
        const snap = await packagedSnapshot();
        const r = analyzeSameModelCache({ ...args, channel: 'packaged-snapshot' }, selectRateCard(args.model, 'packaged-snapshot', null, snap));
        return sendResult(id, { ...r, computed_on: 'local', ledger_epoch: null, ledger_signature: null,
          rate_source_note: `Signed ledger unavailable (${String(e?.message || e).slice(0, 120)}). Rates from the packaged snapshot of ${snap?.last_synced_utc ?? 'unknown date'}: planning only, not live vendor prices.` }, false);
      }
      const r = await callTool(name, args, ctx(s));
      const result = { ...r, computed_on: 'local', ledger_epoch: s.pack.manifest.epoch, ledger_signature: s.pack.signature };
      return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: FAILED_STATUSES.has(r.status) } });
    }
    return out({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) { return out({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } }); }
}

if (process.argv.includes('--verify')) { const s = await ledger(); console.log(JSON.stringify({ epoch: s.pack.manifest.epoch, root: s.pack.manifest.root, signature: s.pack.signature, models: s.index.length }, null, 2)); process.exit(0); }
readline.createInterface({ input: process.stdin }).on('line', (l) => { if (!l.trim()) return; let m; try { m = JSON.parse(l); } catch { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); } Array.isArray(m) ? m.forEach(handle) : handle(m); });
