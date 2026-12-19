// Generic content-hashing helpers used across the ledger (signing, MCP tool
// receipts, the collector). Deliberately has zero dependencies and zero vendor
// knowledge, so it is safe to ship in the public npm package and public repo
// even though lib/ledger/sources.mjs (the vendor scraping/parsing rules) is not.
const enc = new TextEncoder();
export async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', typeof text === 'string' ? enc.encode(text) : text);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
