// Transparency log for the ledger: Merkle root over model documents + Ed25519 signature (WebCrypto).
// The private key lives only on the collector host; the public JWK is published with every pack.
import { sha256Hex, stableStringify } from './hash-utils.mjs';

const enc = new TextEncoder();
const hexToBytes = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export async function leafHash(doc) { return sha256Hex('leaf:' + stableStringify(doc)); }

/** RFC 6962 style: duplicate-free, odd node promoted. Returns hex root. */
export async function merkleRoot(leaves) {
  if (!leaves.length) return await sha256Hex('empty');
  let level = leaves.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? await sha256Hex('node:' + level[i] + level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

export async function merkleProof(leaves, index) {
  const proof = []; let level = leaves.slice(); let i = index;
  while (level.length > 1) {
    const sib = i % 2 ? i - 1 : i + 1;
    if (sib < level.length) proof.push({ side: i % 2 ? 'L' : 'R', hash: level[sib] });
    const next = [];
    for (let k = 0; k < level.length; k += 2) next.push(k + 1 < level.length ? await sha256Hex('node:' + level[k] + level[k + 1]) : level[k]);
    level = next; i = Math.floor(i / 2);
  }
  return proof;
}

export async function verifyProof(leaf, proof, root) {
  let h = leaf;
  for (const p of proof) h = await sha256Hex('node:' + (p.side === 'L' ? p.hash + h : h + p.hash));
  return h === root;
}

export const signingMessage = (m) => `etuki-ledger-pack|${m.epoch}|${m.root}|${m.count}|${m.generated_at}`;

export async function signManifest(manifest, privateJwk) {
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(signingMessage(manifest))));
  const { d, ...pub } = privateJwk;
  return { ...manifest, alg: 'Ed25519', signature: b64u(sig), public_jwk: { kty: pub.kty, crv: pub.crv, x: pub.x }, key_id: (await sha256Hex(pub.x)).slice(0, 16) };
}

export async function verifyManifest(manifest) {
  try {
    const key = await crypto.subtle.importKey('jwk', manifest.public_jwk, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64u(manifest.signature), enc.encode(signingMessage(manifest)));
  } catch { return false; }
}

// ---------- epoch chain ----------
// Every published epoch is linked to the one before it: chain_hash = sha256("etuki-chain|" + previous chain_hash +
// "|" + epoch + "|" + Merkle root). Changing or removing any past epoch changes every later chain_hash, so the
// published history cannot be rewritten or backfilled without it showing. Each link carries its own Ed25519 signature
// (the pack signature itself is unchanged, so clients that only verify the pack keep working). The daily copy on the
// public ledger-data git branch is an independent timestamp of the chain head.
export const GENESIS = 'genesis';
export const chainMessage = (l) => `etuki-ledger-chain|${l.index}|${l.epoch}|${l.root}|${l.count}|${l.prev_chain_hash}|${l.chain_hash}`;
export async function chainHash(prevHash, epoch, root) { return sha256Hex(`etuki-chain|${prevHash || GENESIS}|${epoch}|${root}`); }

/** Next link after `prev` (newest previous link, or null for the first epoch). */
export async function nextChainLink(prev, manifest, privateJwk = null) {
  const index = prev ? Number(prev.index) + 1 : 0;
  const prev_chain_hash = prev?.chain_hash || GENESIS;
  const link = { index, epoch: manifest.epoch, root: manifest.root, count: manifest.count, prev_chain_hash, chain_hash: await chainHash(prev_chain_hash, manifest.epoch, manifest.root) };
  if (!privateJwk) return { ...link, alg: null, signature: null };
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(chainMessage(link))));
  return { ...link, alg: 'Ed25519', signature: b64u(sig), key_id: (await sha256Hex(privateJwk.x)).slice(0, 16) };
}

/**
 * Verify a chain given newest first (as published). Returns { ok, length, head, problems[] }.
 * publicJwk: { kty, crv, x } to check signatures (optional; without it only the hash links are checked).
 */
export async function verifyChain(links, publicJwk = null) {
  const problems = [];
  const asc = [...(links || [])].sort((a, b) => a.index - b.index);
  let key = null;
  if (publicJwk?.x) try { key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: publicJwk.x }, { name: 'Ed25519' }, false, ['verify']); } catch { problems.push('BAD_PUBLIC_KEY'); }
  for (let i = 0; i < asc.length; i++) {
    const l = asc[i], prev = asc[i - 1];
    if (prev && l.index !== prev.index + 1) problems.push(`GAP_BEFORE_${l.index}`);
    if (prev && l.prev_chain_hash !== prev.chain_hash) problems.push(`BROKEN_LINK_${l.index}`);
    if ((await chainHash(l.prev_chain_hash, l.epoch, l.root)) !== l.chain_hash) problems.push(`BAD_HASH_${l.index}`);
    if (key && l.signature && !(await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64u(l.signature), enc.encode(chainMessage(l))))) problems.push(`BAD_SIGNATURE_${l.index}`);
    if (key && !l.signature) problems.push(`UNSIGNED_${l.index}`);
  }
  return { ok: problems.length === 0, length: asc.length, head: asc.at(-1)?.chain_hash ?? null, first_epoch: asc[0]?.epoch ?? null, problems };
}

export async function generateSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return crypto.subtle.exportKey('jwk', pair.privateKey);
}
export { hexToBytes };
