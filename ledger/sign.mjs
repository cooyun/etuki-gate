// Transparency log for the ledger: Merkle root over model documents + Ed25519 signature (WebCrypto).
// The private key lives only on the collector host; the public JWK is published with every pack.
import { sha256Hex, stableStringify } from './sources.mjs';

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

export async function generateSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return crypto.subtle.exportKey('jwk', pair.privateKey);
}
export { hexToBytes };
