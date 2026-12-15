// Build the document set the edge serves. Everything is derived from the consolidated ledger.
import { indexEntry, radar as buildRadar, facts as buildFacts } from './consolidate.mjs';
import { buildBrief } from './brief.mjs';
import { leafHash, merkleRoot, signManifest } from './sign.mjs';
import { sha256Hex } from './sources.mjs';
import { TOOL_NAMES } from './tool-defs.mjs';

const SHARD_BYTES = 1_200_000; // D1 string limit is 2 MB per value; stay well under it
const CHANGES_KEEP = 2000;

function shard(prefix, items, bytes = SHARD_BYTES) {
  const parts = []; let cur = []; let size = 2;
  for (const it of items) {
    const n = JSON.stringify(it).length + 1;
    if (cur.length && size + n > bytes) { parts.push(cur); cur = []; size = 2; }
    cur.push(it); size += n;
  }
  if (cur.length || !parts.length) parts.push(cur);
  return [{ key: `${prefix}:meta`, value: { parts: parts.length, items: items.length } }, ...parts.map((p, i) => ({ key: `${prefix}:${i}`, value: p }))];
}

/** Per-vendor slim documents: only the vendor's own channel, for clients that price offline. */
export function vendorShards(models, ids = Object.keys(models).sort()) {
  const by = new Map();
  for (const id of ids) {
    const d = models[id]; const k = `vendor:${d.vendor}`; const ch = d.channels?.[k];
    if (!ch || !(ch.atoms || []).some((a) => a.to == null)) continue;
    if (!by.has(d.vendor)) by.set(d.vendor, []);
    by.get(d.vendor).push({ id: d.id, vendor: d.vendor, name: d.name, aliases: d.aliases || [], context_window: d.context_window ?? null,
      max_output: d.max_output ?? null, min_cacheable_tokens: d.min_cacheable_tokens ?? null, best_status: ch.status, channels: { [k]: ch } });
  }
  const vendors = [...by.keys()].sort();
  return [...vendors.flatMap((v) => shard(`vendor:${v}`, by.get(v))), { key: 'vendor:index', value: { vendors, models: vendors.map((v) => by.get(v).length) } }];
}

/** Compact row for browser/edge search (keeps edge CPU tiny). */
export const searchRow = (e) => [e.id, e.name, e.vendor, e.st, e.h?.input ?? null, e.h?.output ?? null, e.ctx ?? null, e.tiered ? 1 : 0, e.rel ?? null, (e.aliases || []).slice(0, 4)];

/**
 * consolidated: output of consolidate(); prevChanges: earlier change list; now: ISO; signingJwk: optional Ed25519 private JWK.
 * Returns { docs: [{key, body, sha256}], summary }.
 */
export async function buildDocs(consolidated, { prevChanges = [], now = new Date().toISOString(), signingJwk = null, dualNode = {}, briefHistory = [], briefIndex = [] } = {}) {
  const { models, changes, discrepancies, health } = consolidated;
  const ids = Object.keys(models).sort();
  const index = ids.map((id) => indexEntry(models[id]));
  const radar = buildRadar(models, now, 45);
  const allChanges = [...changes, ...prevChanges].slice(0, CHANGES_KEEP);
  const facts = buildFacts(models, health, { now, tools: TOOL_NAMES, dualNode });
  const date = now.slice(0, 10);
  const brief = buildBrief({ models, index, changes: allChanges, radar, date, now });
  const dates = [date, ...briefHistory.filter((d) => d !== date)].slice(0, 400);
  const bindex = [{ date, quiet: !!brief.quiet }, ...briefIndex.filter((b) => b && b.date !== date)].slice(0, 400);
  // Edge tools scan only priced models with slim fields, so a scan stays inside the free-plan CPU budget.
  const priced = index.filter((e) => e.h?.input != null && e.h?.output != null).map((e) => ({ id: e.id, vendor: e.vendor, name: e.name, st: e.st, ch: e.ch, h: e.h, ctx: e.ctx, tiered: e.tiered, q: e.q, pop: e.pop, rel: e.rel, fs: e.fs }));

  const leaves = await Promise.all(ids.map((id) => leafHash(models[id])));
  const root = await merkleRoot(leaves);
  let manifest = { epoch: now, root, count: ids.length, generated_at: now, leaf_algorithm: 'sha256("leaf:" + canonical_json(model_doc))', node_algorithm: 'sha256("node:" + left + right), odd node promoted' };
  if (signingJwk) manifest = await signManifest(manifest, signingJwk);
  else manifest = { ...manifest, alg: null, signature: null, note: 'Signing key not configured on the collector; root is published unsigned.' };

  const docs = [
    ...ids.map((id) => ({ key: `model:${id}`, value: models[id] })),
    ...shard('index', index),
    ...shard('search', index.map(searchRow), 900_000),
    ...shard('priced', priced, 900_000),
    ...shard('docs', ids.map((id) => models[id])),
    ...shard('leaves', ids.map((id, i) => [id, leaves[i]])),
    ...vendorShards(models, ids),
    { key: 'facts', value: facts },
    { key: 'radar', value: radar },
    { key: 'changes:recent', value: allChanges },
    { key: 'discrepancies', value: discrepancies.slice(0, 1000) },
    { key: `brief:${date}`, value: brief },
    { key: 'brief:latest', value: brief },
    { key: 'brief:dates', value: dates },
    { key: 'brief:index', value: bindex },
    { key: 'pack:latest', value: manifest },
    { key: 'health', value: health },
  ];
  const out = [];
  for (const d of docs) { const body = JSON.stringify(d.value); out.push({ key: d.key, body, sha256: await sha256Hex(body) }); }
  return { docs: out, summary: { models: ids.length, changes: changes.length, discrepancies: discrepancies.length, root, signed: !!manifest.signature, brief_date: date, sources_ok: facts.sources_ok, sources_total: facts.sources_total } };
}

/** Split docs into POST bodies under maxBytes, skipping unchanged keys. */
export function batches(docs, remoteSha = {}, maxBytes = 1_500_000) {
  const changed = docs.filter((d) => remoteSha[d.key] !== d.sha256);
  const out = []; let cur = []; let size = 0;
  for (const d of changed) {
    const n = d.body.length + d.key.length + 120;
    if (cur.length && size + n > maxBytes) { out.push(cur); cur = []; size = 0; }
    cur.push(d); size += n;
  }
  if (cur.length) out.push(cur);
  return { batches: out, changed: changed.length, unchanged: docs.length - changed.length };
}
