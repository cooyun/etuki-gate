// Build the document set the edge serves. Everything is derived from the consolidated ledger.
import { indexEntry, radar as buildRadar, facts as buildFacts, qualityGate, freeModels } from './consolidate.mjs';
import { buildBrief } from './brief.mjs';
import { leafHash, merkleRoot, signManifest, nextChainLink } from './sign.mjs';
import { sha256Hex } from './hash-utils.mjs';
import { LISTED_TOOL_NAMES as TOOL_NAMES } from './tool-defs.mjs';
import { vendorGrade } from './compare.mjs';
import { cardFromEntry, FEATURED_STATUSES, DIR_PAGE } from './cards.mjs';
import { provenanceRow } from './provenance.mjs';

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
const BAD_ID = /-and-(?:claude|gpt|gemini)-|^(?:us-gov|us|eu|ap)-(?:[a-z]+-)?\d\/|@default$|-default$/;

export async function buildDocs(consolidated, { prevChanges = [], now = new Date().toISOString(), signingJwk = null, dualNode = {}, briefHistory = [], briefIndex = [], prevChain = [] } = {}) {
  const { models, changes, discrepancies, health, notices = [] } = consolidated;
  const retired = Object.keys(models).filter((id) => BAD_ID.test(id)).sort();
  for (const id of retired) delete models[id];
  const ids = Object.keys(models).sort();
  const index = ids.map((id) => indexEntry(models[id]));
  const radar = buildRadar(models, now, 45);
  const allChanges = [...changes, ...prevChanges].filter((c) => !BAD_ID.test(c.model)).slice(0, CHANGES_KEEP);
  const facts = buildFacts(models, health, { now, tools: TOOL_NAMES, dualNode });
  facts.quality = qualityGate(models).metrics; // published so anyone can check the gate the run passed
  facts.retired_ids = retired;
  const date = now.slice(0, 10);
  const brief = buildBrief({ models, index, changes: allChanges, radar, date, now });
  const dates = [date, ...briefHistory.filter((d) => d !== date)].slice(0, 400);
  const bindex = [{ date, quiet: !!brief.quiet }, ...briefIndex.filter((b) => b && b.date !== date)].slice(0, 400);
  // Edge tools scan only priced models with slim fields, so a scan stays inside the free-plan CPU budget.
  const priced = index.filter((e) => e.h?.input != null && e.h?.output != null).map((e) => ({ id: e.id, vendor: e.vendor, name: e.name, st: e.st, ch: e.ch, h: e.h, ctx: e.ctx, tiered: e.tiered, q: e.q, pop: e.pop, rel: e.rel, fs: e.fs }));

  // Page views precomputed here (unlimited CPU) so every edge page parses only a small document.
  const pricedVendor = priced.filter((e) => vendorGrade(e));
  const featured = index.filter((e) => FEATURED_STATUSES.includes(e.st) && e.h?.input != null).map((e) => cardFromEntry(e, now));
  const dirCards = index.map((e) => cardFromEntry(e, now)).sort((a, b) => a.model_id.localeCompare(b.model_id) || a.channel.localeCompare(b.channel));
  const dirPages = []; for (let i = 0; i < dirCards.length; i += DIR_PAGE) dirPages.push(dirCards.slice(i, i + DIR_PAGE));
  const dirMeta = { pages: Math.max(1, dirPages.length), size: DIR_PAGE, total: dirCards.length, priced: dirCards.filter((c) => c.unit === 'token' && c.rates.input !== null && c.rates.output !== null).length,
    channels: new Set(dirCards.map((c) => c.channel)).size, providers: new Set(dirCards.map((c) => c.provider)).size };
  const byVendor = new Map();
  for (const e of index) { if (!['VERIFIED', 'AUTHORITATIVE_SINGLE'].includes(e.st)) continue; if (!byVendor.has(e.vendor)) byVendor.set(e.vendor, []); byVendor.get(e.vendor).push(e); }
  const modelsView = { vendors: [...byVendor.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([v, list]) => ({ vendor: v, count: list.length, rows: [...list].sort((a, b) => String(b.rel || '').localeCompare(String(a.rel || '')) || a.id.localeCompare(b.id)).slice(0, 40).map(searchRow) })) };
  const pricedIds = index.filter((e) => e.st === 'VERIFIED' || e.st === 'AUTHORITATIVE_SINGLE').map((e) => e.id);

  const leaves = await Promise.all(ids.map((id) => leafHash(models[id])));
  const root = await merkleRoot(leaves);
  let manifest = { epoch: now, root, count: ids.length, generated_at: now, leaf_algorithm: 'sha256("leaf:" + canonical_json(model_doc))', node_algorithm: 'sha256("node:" + left + right), odd node promoted' };
  if (signingJwk) manifest = await signManifest(manifest, signingJwk);
  else manifest = { ...manifest, alg: null, signature: null, note: 'Signing key not configured on the collector; root is published unsigned.' };
  // Epoch chain: this epoch links to the newest published one (prevChain newest first). See sign.mjs.
  const chainPrev = (Array.isArray(prevChain) ? prevChain : []).filter((l) => l && l.epoch !== now).sort((a, b) => b.index - a.index);
  const link = await nextChainLink(chainPrev[0] || null, manifest, signingJwk);
  manifest = { ...manifest, chain_index: link.index, prev_chain_hash: link.prev_chain_hash, chain_hash: link.chain_hash, chain_signature: link.signature };
  const chainLog = [link, ...chainPrev].slice(0, 20000);

  const docs = [
    ...ids.map((id) => ({ key: `model:${id}`, value: models[id] })),
    ...shard('index', index),
    ...shard('search', index.map(searchRow), 900_000),
    ...shard('priced', priced, 900_000),
    ...shard('docs', ids.map((id) => models[id])),
    ...shard('leaves', ids.map((id, i) => [id, leaves[i]])),
    ...shard('provenance', ids.map((id) => provenanceRow(models[id], Date.parse(now))), 900_000),
    ...vendorShards(models, ids),
    { key: 'priced:vendor', value: pricedVendor },
    { key: 'cards:featured', value: featured },
    { key: 'dir:meta', value: dirMeta },
    ...dirPages.map((p, i) => ({ key: `dir:${i}`, value: p })),
    { key: 'view:models', value: modelsView },
    { key: 'ids:priced', value: pricedIds },
    { key: 'facts', value: facts },
    { key: 'radar', value: radar },
    { key: 'free:models', value: freeModels(models, now) },
    { key: 'notices:vendor', value: notices.slice(0, 200) },
    { key: 'changes:recent', value: allChanges },
    { key: 'discrepancies', value: discrepancies.slice(0, 1000) },
    { key: `brief:${date}`, value: brief },
    { key: 'brief:latest', value: brief },
    { key: 'brief:dates', value: dates },
    { key: 'brief:index', value: bindex },
    { key: 'pack:latest', value: manifest },
    { key: 'chain:log', value: chainLog },
    { key: 'health', value: health },
  ];
  const out = [];
  for (const d of docs) { const body = JSON.stringify(d.value); out.push({ key: d.key, body, sha256: await sha256Hex(body) }); }
  return { docs: out, summary: { models: ids.length, changes: changes.length, discrepancies: discrepancies.length, root, signed: !!manifest.signature, chain_index: link.index, chain_hash: link.chain_hash, brief_date: date, sources_ok: facts.sources_ok, sources_total: facts.sources_total } };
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
