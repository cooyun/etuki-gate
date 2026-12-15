// Loads the published, signed ledger from www.etuki.com into memory for the compute node and the GitHub job runner.
// Same documents the edge serves; no private data, no CRON_SECRET.
import { existsSync } from 'node:fs';

const here = new URL('.', import.meta.url);
export const LIB = existsSync(new URL('../../lib/ledger/tools.mjs', here)) ? new URL('../../lib/ledger/', here) : new URL('../ledger/', here);
const lib = (f) => import(new URL(f, LIB).href);
if (!globalThis.crypto?.subtle) globalThis.crypto = (await import('node:crypto')).webcrypto;

const BASE = (process.env.ETUKI_BASE || 'https://www.etuki.com').replace(/\/$/, '');
async function getJson(path, { timeoutMs = 60000 } = {}) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
  try { const r = await fetch(BASE + path, { signal: ac.signal, headers: { accept: 'application/json', 'user-agent': 'etuki-compute' } }); if (!r.ok) throw new Error(`${path} HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}

export async function createLedger({ log = () => {} } = {}) {
  const [{ resolveModel }, { indexEntry }, { callTool }, { planById }] = await Promise.all([lib('resolve.mjs'), lib('consolidate.mjs'), lib('tools.mjs'), lib('plans.mjs')]);
  const ext = {};
  for (const rel of ['../prompt-cache-surgeon.mjs', '../../etuki-gate-public-repo/prompt-cache-surgeon.mjs']) {
    const u = new URL(rel, here); if (existsSync(u)) { try { ext.auditPromptCachePayload = (await import(u.href)).auditPromptCachePayload; break; } catch {} }
  }
  let mem = { epoch: null, models: {}, index: [], raw: new Map(), loadedAt: 0 };
  async function load() {
    const facts = await getJson('/api/v1/ledger/facts').catch(() => null);
    if (!facts?.data_epoch) throw new Error('ledger not published');
    if (facts.data_epoch === mem.epoch) return false;
    const meta = await getJson('/api/v1/ledger/pack/docs');
    const parts = [];
    for (let i = 0; i < (meta.parts || 0); i++) parts.push(await getJson(`/api/v1/ledger/pack/docs/${i}`));
    const docs = parts.flat(); const models = Object.fromEntries(docs.map((d) => [d.id, d]));
    const index = docs.map(indexEntry);
    mem = { epoch: facts.data_epoch, models, index, raw: new Map([['facts', facts]]), loadedAt: Date.now() };
    log(`ledger ${facts.data_epoch}: ${docs.length} models`);
    return true;
  }
  const doc = async (key) => {
    if (mem.raw.has(key)) return mem.raw.get(key);
    const v = await getJson(`/api/v1/ledger/raw/${encodeURIComponent(key)}`).catch(() => null);
    mem.raw.set(key, v); return v;
  };
  const ctx = ({ plan = 'free', progress } = {}) => {
    const p = planById(plan);
    return { now: Date.now(), plan: { id: p.id, limits: p.limits }, ext, progress: progress || (() => {}), doc,
      getModel: async (q) => { const d = mem.models[q]; if (d) return { query: q, doc: d, confidence: 1 }; const r = resolveModel(q, mem.index); return { query: q, doc: r.match ? mem.models[r.match.id] : null, confidence: r.confidence, candidates: r.candidates }; },
      index: async () => mem.index, radar: async () => (await doc('radar')) || [], facts: async () => mem.raw.get('facts') };
  };
  const unload = () => { mem = { epoch: null, models: {}, index: [], raw: new Map(), loadedAt: 0 }; };
  return { load, unload, ctx, callTool, state: () => ({ epoch: mem.epoch, models: mem.index.length, loaded_at: mem.loadedAt ? new Date(mem.loadedAt).toISOString() : null }) };
}
