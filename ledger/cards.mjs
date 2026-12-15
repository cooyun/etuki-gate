// Catalog cards (the shape the calculator, directory and catalog APIs use), derived from ledger index entries.
// Shared by the collector (precomputed views) and the edge (single-model cards), so both always agree.
export const CARD_STATUS = { VERIFIED: 'corroborated', AUTHORITATIVE_SINGLE: 'corroborated', CORROBORATED_SECONDARY: 'corroborated', SECONDARY_SINGLE: 'single_source', CONFLICT: 'conflict', NEEDS_REVIEW: 'conflict', DISCOVERED: 'single_source', EMPTY: 'single_source', REJECTED: 'conflict' };
const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
export const cardSlug = (id) => String(id).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
export function cardFromEntry(e, epoch) {
  const channel = e.ch || 'unpriced';
  return { key: `${channel}|${e.id}`, model_id: e.id, channel, name: e.name || e.id, provider: e.vendor, slug: cardSlug(e.id),
    status: CARD_STATUS[e.st] || 'single_source', ledger_status: e.st || null,
    rates: { input: num(e.h?.input), output: num(e.h?.output), cache_read: num(e.h?.cache_read), cache_write: num(e.h?.cache_write) },
    unit: e.h?.input != null ? 'token' : 'unknown', release_date: e.rel ?? null, context_tokens: num(e.ctx), observed_at: e.upd || epoch,
    source: `Etuki ledger (${e.st})`, detail_url: `/models/${e.id}`, calculator_url: `/calculator?model=${encodeURIComponent(e.id)}&channel=${encodeURIComponent(channel)}` };
}
export const FEATURED_STATUSES = ['VERIFIED', 'AUTHORITATIVE_SINGLE', 'CORROBORATED_SECONDARY'];
export const DIR_PAGE = 30;
