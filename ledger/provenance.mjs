// Per-source provenance for one model document: when each source was last polled, when the price it reports last
// moved, when the vendor's own pricing page last confirmed the vendor price, and a stale-consensus flag.
//
// Why: two aggregators (OpenRouter, LiteLLM, models.dev) agreeing with each other only proves they agree; both can lag
// a vendor change. The vendor channel's price counts as fresh only when the vendor's own pricing page confirmed it
// recently. Everything here is derived from the evidence already stored on each price atom (source, time, hash).

export const STALE_CONSENSUS_DAYS = 14;
const ms = (t) => { const x = Date.parse(t || ''); return Number.isFinite(x) ? x : null; };
const iso = (x) => (x === null || x === undefined ? null : new Date(x).toISOString());
const keyOf = (a) => `${a.dim}|${JSON.stringify(a.tier ?? null)}|${JSON.stringify(a.mod ?? null)}`;
export const isVendorSource = (src, vendor) => typeof src === 'string' && (vendor ? src.startsWith(`vendor:${vendor}:`) || src === `vendor:${vendor}` : src.startsWith('vendor:'));
export const sourceKind = (src) => (String(src).startsWith('vendor:') ? 'vendor_page' : 'aggregator');

/**
 * @param {any} doc model document
 * @param {number} [now] ms
 * @returns {{ source_timestamps: Record<string, any>, vendor_page_verified_utc: string|null, vendor_page_url: string|null,
 *   stale_consensus_flag: boolean, stale_consensus_reason: string|null, channels: Record<string, any>, method: string }}
 */
export function provenanceOf(doc, now = Date.now()) {
  const src = {};
  const touch = (s, field, t) => { if (t === null) return; const r = (src[s] ||= { kind: sourceKind(s), first_seen_utc: doc?.first_seen?.[s] ?? null, last_polled_utc: null, last_rate_change_utc: null, channels: 0 }); if (!r[field] || ms(r[field]) < t) r[field] = iso(t); };
  const channels = {};
  for (const [chName, ch] of Object.entries(doc?.channels || {})) {
    const atoms = ch?.atoms || [];
    const closed = new Set(atoms.filter((a) => a.to != null).map(keyOf));
    const cur = atoms.filter((a) => a.to == null);
    const seen = new Set();
    let firstParty = false, newest = null;
    for (const a of cur) {
      const moved = closed.has(keyOf(a)) ? ms(a.from) : null; // a closed predecessor exists: the price moved at a.from
      for (const e of a.ev || []) {
        const t = ms(e.at);
        touch(e.src, 'last_polled_utc', t);
        if (moved !== null) touch(e.src, 'last_rate_change_utc', moved);
        if (!seen.has(e.src)) { seen.add(e.src); if (src[e.src]) src[e.src].channels++; }
        if (isVendorSource(e.src) || (chName.startsWith('router:') && e.src === chName.slice(7))) firstParty = true;
        if (t !== null && (newest === null || t > newest)) newest = t;
      }
    }
    channels[chName] = { status: ch?.status ?? null, sources: [...seen], first_party_evidence: firstParty, newest_evidence_utc: iso(newest),
      consensus_only: !firstParty && ['VERIFIED', 'CORROBORATED_SECONDARY'].includes(ch?.status) };
  }
  // Vendor page confirmation of the vendor's own channel.
  const vch = doc?.channels?.[`vendor:${doc?.vendor}`];
  let vp = null, vpUrl = null;
  for (const a of (vch?.atoms || []).filter((x) => x.to == null)) for (const e of a.ev || []) {
    if (!isVendorSource(e.src, doc.vendor)) continue;
    const t = ms(e.at); if (t !== null && (vp === null || t > vp)) { vp = t; vpUrl = e.url || vpUrl; }
  }
  let flag = false, reason = null;
  if (!vch) reason = 'NO_VENDOR_CHANNEL'; // only resellers/routers list it: each channel's price is that channel's own
  else if (vp === null) { flag = true; reason = 'AGGREGATOR_AGREEMENT_WITHOUT_VENDOR_PAGE'; }
  else if (now - vp > STALE_CONSENSUS_DAYS * 86400e3) { flag = true; reason = `VENDOR_PAGE_CHECK_OLDER_THAN_${STALE_CONSENSUS_DAYS}D`; }
  return { source_timestamps: src, vendor_page_verified_utc: iso(vp), vendor_page_url: vpUrl, stale_consensus_flag: flag, stale_consensus_reason: reason, channels,
    method: `last_polled_utc = newest retrieval of that source behind a current price; last_rate_change_utc = when a price that source supports replaced an earlier one. stale_consensus_flag is true when the vendor channel's price rests on aggregator agreement without the vendor's own pricing page confirming it within ${STALE_CONSENSUS_DAYS} days.` };
}

/** Compact row for the published provenance index (one per model). */
export function provenanceRow(doc, now = Date.now()) {
  const p = provenanceOf(doc, now);
  return { id: doc.id, vendor: doc.vendor, st: doc.best_status ?? null, vp: p.vendor_page_verified_utc, sc: p.stale_consensus_flag, scr: p.stale_consensus_reason,
    src: Object.fromEntries(Object.entries(p.source_timestamps).map(([k, v]) => [k, [v.last_polled_utc, v.last_rate_change_utc]])) };
}

/** Expand a compact row back to the public field names. */
export function expandProvenanceRow(r) {
  return { model_id: r.id, vendor: r.vendor, status: r.st, vendor_page_verified_utc: r.vp, stale_consensus_flag: r.sc, stale_consensus_reason: r.scr,
    source_timestamps: Object.fromEntries(Object.entries(r.src || {}).map(([k, [polled, changed]]) => [k, { kind: sourceKind(k), last_polled_utc: polled, last_rate_change_utc: changed }])) };
}
