// Model comparison, alternatives and badge helpers. Pure ESM: every number comes from ledger documents.
import { priceUsage } from './kernel.mjs';
import { parseRate, usd30, toCount } from './decimal.mjs';

export const LEDGER_GRADE_STATUSES = ['VERIFIED', 'AUTHORITATIVE_SINGLE'];
export const isLedgerGrade = (st) => LEDGER_GRADE_STATUSES.includes(st);
/** Index/priced entry whose headline price is the vendor's own, ledger-grade rate card (not a router's resale price). */
export const vendorGrade = (e) => !!e && isLedgerGrade(e.st) && String(e.ch || '').startsWith('vendor:');
/** Full model document with a ledger-grade vendor channel. */
export const vendorGradeDoc = (d) => !!d && isLedgerGrade(d.channels?.[`vendor:${d.vendor}`]?.status);

/** Standard workloads used on comparison pages. Token counts are strings so they scale to any size. */
export const WORKLOADS = [
  { id: 'chat', label: 'Chat turn', note: '2K prompt, 500 output', input: '2000', output: '500' },
  { id: 'rag', label: 'Retrieval answer', note: '50K prompt, 1K output', input: '50000', output: '1000' },
  { id: 'agent', label: 'Agent step, cached prefix', note: '40K cached + 5K new prompt, 1.5K output', input: '5000', cache_read: '40000', output: '1500' },
  { id: 'long', label: 'Long document', note: '250K prompt, 2K output', input: '250000', output: '2000' },
  { id: 'million', label: 'Million-token context', note: '1M prompt, 4K output', input: '1000000', output: '4000' },
];

const usageOf = (w) => ({ input: BigInt(w.input), cache_read: BigInt(w.cache_read || 0), cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n,
  output: BigInt(w.output), storage_token_hours: 0n, ok: true, notes: [], reasoning_tokens: 0n });

/** Exact cost of one workload on a model's default channel (vendor first). */
export function priceWorkload(doc, w, { now, channel } = {}) {
  if (!doc) return { usd: null, reason: 'MODEL_NOT_IN_LEDGER' };
  const u = usageOf(w);
  const ctx = doc.context_window ? toCount(doc.context_window) : null;
  if (ctx !== null && u.input + u.cache_read > ctx) return { usd: null, reason: 'EXCEEDS_CONTEXT_WINDOW' };
  const p = priceUsage(doc, u, { now, channel });
  if (!p.ok) return { usd: null, reason: (p.issues || [])[0] || 'UNKNOWN_RATE' };
  return { usd: usd30(p.expected30), channel: p.channel, tier_unverified: !!p.tier_unverified, reason: p.tier_unverified ? 'TIER_UNVERIFIED' : null };
}

/** Blended headline price (3 input : 1 output) per 1M tokens, as a scaled BigInt; null when unpriced. */
export function blended(e) {
  const i = parseRate(e?.h?.input), o = parseRate(e?.h?.output);
  return i === null || o === null ? null : (3n * i + o) / 4n;
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const idSlug = (id) => String(id || '').replace('/', '-');
export function compareSlug(a, b) { const [x, y] = [idSlug(a), idSlug(b)].sort(); return `${x}-vs-${y}`; }
export function splitCompareSlug(slug) {
  const s = String(slug || '').toLowerCase(); const i = s.indexOf('-vs-');
  return i > 0 && i < s.length - 4 ? [s.slice(0, i), s.slice(i + 4)] : null;
}
/** "anthropic-claude-sonnet-5-5" -> ["anthropic/claude-sonnet-5-5", "anthropic-claude/sonnet-5-5", …] */
export function slugCandidates(part) {
  const out = []; const p = String(part || '').toLowerCase();
  for (let i = p.indexOf('-'); i > 0; i = p.indexOf('-', i + 1)) out.push(p.slice(0, i) + '/' + p.slice(i + 1));
  return out;
}

/**
 * Cheaper models that fit the same context. Quality is compared with a published benchmark index only when the ledger
 * has one for the target and at least three candidates; otherwise the list is explicitly price-only.
 */
export function alternativesFor(target, priced, { limit = 12 } = {}) {
  const B = blended(target);
  if (B === null || B === 0n) return { basis: null, items: [] };
  const tctx = target.ctx ? toCount(target.ctx) : null;
  const cands = (priced || []).filter((e) => e.id !== target.id && vendorGrade(e) && (tctx === null || (e.ctx && toCount(e.ctx) >= tctx)))
    .map((e) => ({ e, b: blended(e) })).filter((x) => x.b !== null && x.b < B);
  const tq = target.q == null ? null : Number(target.q);
  const withQ = tq === null ? [] : cands.filter((x) => x.e.q != null && Number(x.e.q) >= 0.9 * tq);
  const useQ = withQ.length >= 3;
  const pool = useQ ? withQ : cands.filter((x) => x.b * 20n >= B); // price-only: skip toy models more than 20x cheaper
  pool.sort((x, y) => (useQ ? cmp(x.b, y.b) : (y.e.pop || 0) - (x.e.pop || 0) || cmp(x.b, y.b)));
  return { basis: useQ ? 'BENCHMARK_INDEX' : 'PRICE_ONLY', items: pool.slice(0, limit).map((x) => ({
    id: x.e.id, name: x.e.name, vendor: x.e.vendor, status: x.e.st, h: x.e.h, ctx: x.e.ctx, q: x.e.q ?? null, tiered: !!x.e.tiered,
    saving_pct: Number(((B - x.b) * 1000n) / B) / 10 })) };
}

/** Popular cross-vendor pairs in the same price band (within 3x), for the comparison hub. */
export function comparePairs(priced, { limit = 60, top = 36 } = {}) {
  const pool = (priced || []).filter((e) => vendorGrade(e) && blended(e) !== null).sort((a, b) => (b.pop || 0) - (a.pop || 0)).slice(0, top);
  const pairs = [];
  for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) {
    const a = pool[i], b = pool[j]; if (a.vendor === b.vendor) continue;
    const x = blended(a), y = blended(b); const hi = x > y ? x : y, lo = x > y ? y : x;
    if (lo === 0n || hi > lo * 3n) continue;
    pairs.push({ a, b, slug: compareSlug(a.id, b.id), score: (a.pop || 0) + (b.pop || 0) });
  }
  return pairs.sort((p, q) => q.score - p.score || p.slug.localeCompare(q.slug)).slice(0, limit);
}

// ---------- badges ----------
const escXml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
export function badgeSvg(left, right, color = '#10b981') {
  const w = (t) => Math.round(String(t).length * 6.6 + 14);
  const lw = w(left), rw = w(right), W = lw + rw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="20" role="img" aria-label="${escXml(left)}: ${escXml(right)}"><title>${escXml(left)}: ${escXml(right)}</title>`
    + `<clipPath id="r"><rect width="${W}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#0f172a"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/></g>`
    + `<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${escXml(left)}</text><text x="${lw + rw / 2}" y="14">${escXml(right)}</text></g></svg>`;
}
export function modelBadgeText(entry) {
  if (!entry) return ['etuki', 'model not in ledger', '#64748b'];
  const h = entry.h || {};
  if (h.input == null || h.output == null) return [entry.name || entry.id, 'not priced yet', '#64748b'];
  return [entry.name || entry.id, `$${h.input} in · $${h.output} out /1M`, vendorGrade(entry) ? '#10b981' : '#d97706'];
}
