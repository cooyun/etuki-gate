// Consolidation: observations -> model documents with field-level quorum, anomaly gates and price history.
// Pure ESM; runs on the collector host (gw-sg / CI). The Worker never consolidates.
import { modelSlug, canonicalVendor, canonicalId } from './resolve.mjs';
import { parseRate, absBig, toCount } from './decimal.mjs';
import { stableStringify } from './hash-utils.mjs';

const AGREE_REL_PPM = 5000n; // 0.5 %: different datasets round differently
export const STATUS_RANK = { VERIFIED: 0, AUTHORITATIVE_SINGLE: 1, CORROBORATED_SECONDARY: 2, SECONDARY_SINGLE: 3, NEEDS_REVIEW: 7, CONFLICT: 8, REJECTED: 9 };
export const LEDGER_GRADE = new Set(['VERIFIED', 'AUTHORITATIVE_SINGLE']);
// Vendors whose pricing page lists their whole catalog (checked by hand; add a vendor only after checking).
const COMPLETE_VENDOR_PAGES = new Set(['deepseek']);
const HISTORY_CAP = 300;

// starts_at separates a rate announced for a later date (post-promotion) from the rate in force now.
const keyOf = (a, wildTtl = false) => [a.dim, a.tier?.gt ?? '', a.tier?.lte ?? '', a.mod?.batch ? 1 : 0, a.mod?.geo || 'global', wildTtl ? '*' : a.mod?.ttl ?? '', a.mod?.svc || 'standard', a.starts_at || ''].join('|');
const sameDimFamily = (a, b) => a.dim === b.dim && !!a.mod?.batch === !!b.mod?.batch && (a.mod?.svc || 'standard') === (b.mod?.svc || 'standard') && (a.mod?.geo || 'global') === (b.mod?.geo || 'global');
function agrees(x, y) {
  const a = parseRate(x), b = parseRate(y);
  if (a === null || b === null) return false;
  if (a === b) return true;
  const base = a > b ? a : b;
  return absBig(a - b) * 1000000n <= base * AGREE_REL_PPM;
}
// A source without TTL detail (null) describes the provider's default write, i.e. the shortest TTL tier.
const ttlCompatible = (sec, auth) => { const s = sec.mod?.ttl ?? null, a = auth.mod?.ttl ?? null; return s === a || (s === null && (a === '5m' || a === null)) || (a === null && s === '5m'); };
const isAuthoritativeFor = (rec, channel) => (rec.kind === 'vendor_page' && channel.startsWith('vendor:')) || (rec.kind === 'router' && channel.startsWith('router:'));

function groupBy(list, f) { const m = new Map(); for (const x of list) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }

/** Split ids that one source lists with several dated variants priced differently (e.g. -2411 vs -2502). */
function splitDatedVariants(records) {
  const bySrcModel = groupBy(records, (r) => `${r.source}|${r.channel}|${r.model_id}`);
  for (const group of bySrcModel.values()) {
    const raws = groupBy(group, (r) => r.raw_id);
    if (raws.size < 2) continue;
    const prints = new Set([...raws.values()].map((g) => stableStringify(g[0].dims)));
    if (prints.size < 2) continue;
    if (new Set(group.map((r) => modelSlug(r.raw_id, { keepDate: true }))).size < 2) continue; // same model, other region/tier: not a dated variant
    for (const r of group) { const dated = modelSlug(r.raw_id, { keepDate: true }); if (dated && r.vendor) r.model_id = `${r.vendor}/${dated}`; }
  }
}

function pickReleaseDate(model_id, recs) {
  const order = ['vendor_api', 'vendor_page', 'dataset', 'router', 'benchmark'];
  const cands = recs.filter((r) => r.release_date).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const code = /-(\d{2})(\d{2})$/.exec(String(model_id)); // YYMM in ids such as pixtral-large-2502
  for (const c of cands) {
    if (code) {
      const y = 2000 + Number(code[1]), mo = Number(code[2]);
      if (mo >= 1 && mo <= 12) {
        const d = new Date(c.release_date); const diff = Math.abs((d.getUTCFullYear() - y) * 12 + (d.getUTCMonth() + 1 - mo));
        if (diff > 2) continue; // contradicts the id's own date code: never publish it
      }
    }
    return { value: c.release_date, source: c.source };
  }
  if (code) { const y = 2000 + Number(code[1]), mo = Number(code[2]); if (mo >= 1 && mo <= 12) return { value: `${y}-${String(mo).padStart(2, '0')}-01`, source: 'derived_from_model_id_date_code' }; }
  return null;
}

function gateChannel(atoms, channel) {
  const current = atoms.filter((a) => a.to == null && a.status !== 'REJECTED');
  for (const a of current) {
    if (a.dim === 'geo_multiplier' || a.dim === 'batch_multiplier') continue;
    const p = parseRate(a.usd);
    if (p === null) { a.status = 'REJECTED'; a.reason = 'UNPARSABLE'; continue; }
    if (p === 0n && !/free/.test(channel) && ['input', 'output'].includes(a.dim)) { a.status = 'REJECTED'; a.reason = 'ZERO_PRICE_IN_PAID_CHANNEL'; continue; }
    if (a.dim === 'cache_read') {
      const inp = current.find((b) => b.dim === 'input' && keyOf({ ...b, dim: 'x' }) === keyOf({ ...a, dim: 'x' }));
      if (inp && parseRate(inp.usd) !== null && p > parseRate(inp.usd)) { a.status = 'REJECTED'; a.reason = 'CACHE_READ_ABOVE_INPUT'; }
    }
    if (a.mod?.batch) {
      const std = current.find((b) => !b.mod?.batch && b.dim === a.dim && (b.tier?.gt ?? '') === (a.tier?.gt ?? '') && (b.mod?.ttl ?? null) === (a.mod?.ttl ?? null));
      if (std && parseRate(std.usd) !== null && p > parseRate(std.usd)) { a.status = 'REJECTED'; a.reason = 'BATCH_ABOVE_STANDARD'; }
      else if (std && parseRate(std.usd) > 0n) {
        const r = (p * 1000n) / parseRate(std.usd); // per-mille
        const siblings = current.filter((b) => b.mod?.batch && b !== a).map((b) => {
          const s = current.find((c) => !c.mod?.batch && c.dim === b.dim && (c.tier?.gt ?? '') === (b.tier?.gt ?? '') && (c.mod?.ttl ?? null) === (b.mod?.ttl ?? null));
          return s && parseRate(s.usd) > 0n ? (parseRate(b.usd) * 1000n) / parseRate(s.usd) : null; }).filter((x) => x !== null);
        if (siblings.length && siblings.every((s) => absBig(s - r) > 150n)) { a.status = 'NEEDS_REVIEW'; a.reason = 'BATCH_RATIO_INCONSISTENT_WITH_SIBLINGS'; }
      }
    }
  }
}

/**
 * observations: collector output; previous: { [model_id]: doc }; now: ISO string.
 * Returns { models, changes, discrepancies, health }.
 */
// Display names: drop icon glyphs scraped from vendor pages (Unicode private use area) and a router's "Vendor: " prefix.
export function cleanName(name, vendor) {
  let n = String(name || '').replace(/[\uE000-\uF8FF\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  const m = n.match(/^([A-Za-z0-9 .&-]{2,30}):\s+(.+)$/);
  if (m && vendor && m[1].toLowerCase().replace(/[^a-z0-9]/g, '').startsWith(String(vendor).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4))) n = m[2];
  return n;
}

// "Unknown is null, never $0": a zero rate counts only when the vendor's own page/API publishes it or the model id is an
// explicit free variant (":free", "-free"). Secondary datasets often write 0 for "not listed".
export const FREE_ID = /(?::|-)free$/i;
/** Free-variant channels (e.g. router:openrouter-free): $0 is their real price, but they are never a default channel. */
export const isFreeChannel = (ch) => /-free$/.test(String(ch || ''));
export function zeroPolicy(r, kind) {
  const trusted = kind === 'vendor_page' || kind === 'vendor_api' || FREE_ID.test(String(r.model_id || '')) || FREE_ID.test(String(r.raw_id || '')) || isFreeChannel(r.channel);
  return (r.dims || []).filter((d) => trusted || !(d.usd !== null && /^0(\.0+)?$/.test(String(d.usd))));
}

/**
 * Data-quality gate run before every publication. Returns { ok, metrics, problems }.
 *  - silent zeros: current atoms priced 0 on a non-free model from anything but the vendor itself
 *  - mislabelled vendor channels: vendor:<v> on a model whose vendor is not <v>, or resting only on secondary evidence
 *  - evidence: current atoms without a source URL or retrieval time
 */
export function qualityGate(models, { maxZeroPct = 0.5, maxMislabelPct = 1, maxNoEvidencePct = 0.5 } = {}) {
  let atoms = 0, zeros = 0, noEv = 0, vendorCh = 0, mislabel = 0; const samples = { zeros: [], mislabel: [], no_evidence: [] };
  for (const d of Object.values(models)) for (const [ch, c] of Object.entries(d.channels || {})) {
    if (ch.startsWith('vendor:')) {
      vendorCh++;
      const wrongVendor = ch !== `vendor:${d.vendor}`;
      const onlySecondary = (c.atoms || []).filter((a) => a.to == null).every((a) => (a.ev || []).every((e) => !/^vendor/.test(String(e.src || ''))));
      if (wrongVendor || (onlySecondary && (c.status === 'VERIFIED' || c.status === 'AUTHORITATIVE_SINGLE'))) { mislabel++; if (samples.mislabel.length < 5) samples.mislabel.push(`${d.id} ${ch}`); }
    }
    for (const a of c.atoms || []) {
      if (a.to != null) continue; atoms++;
      if (/^0(\.0+)?$/.test(String(a.usd)) && !FREE_ID.test(d.id) && !isFreeChannel(ch) && !(a.ev || []).some((e) => /^vendor/.test(String(e.src || '')))) { zeros++; if (samples.zeros.length < 5) samples.zeros.push(`${d.id} ${ch} ${a.dim}`); }
      if (!(a.ev || []).some((e) => e.url && e.at)) { noEv++; if (samples.no_evidence.length < 5) samples.no_evidence.push(`${d.id} ${ch} ${a.dim}`); }
    }
  }
  const pct = (n, of) => (of ? Number(((n / of) * 100).toFixed(3)) : 0);
  const metrics = { atoms, silent_zero_pct: pct(zeros, atoms), vendor_channels: vendorCh, mislabelled_vendor_pct: pct(mislabel, vendorCh), no_evidence_pct: pct(noEv, atoms) };
  const problems = [];
  if (metrics.silent_zero_pct > maxZeroPct) problems.push(`silent $0 on ${metrics.silent_zero_pct}% of prices (max ${maxZeroPct}%)`);
  if (metrics.mislabelled_vendor_pct > maxMislabelPct) problems.push(`${metrics.mislabelled_vendor_pct}% of vendor channels mislabelled (max ${maxMislabelPct}%)`);
  if (metrics.no_evidence_pct > maxNoEvidencePct) problems.push(`${metrics.no_evidence_pct}% of prices without source evidence (max ${maxNoEvidencePct}%)`);
  return { ok: !problems.length, metrics, problems, samples };
}

// State carried from earlier runs is held to today's rules: a "vendor:<x>" channel whose <x> is not the model's vendor
// (resellers labelled by an older classifier) becomes "host:<x>", and current zero prices with no vendor evidence are
// dropped (they meant "not listed"). History (atoms with a validity end) is kept untouched for the time machine.
export function sanitizePrev(prev, vendor = prev?.vendor) {
  if (!prev?.channels) return prev;
  const channels = {};
  for (const [k, ch] of Object.entries(prev.channels)) {
    const m = /^vendor:(.+)$/.exec(k);
    const key = m && m[1] !== vendor ? `host:${m[1]}` : k;
    const atoms = (ch.atoms || []).filter((a) => a.to != null || FREE_ID.test(String(prev.id || '')) || isFreeChannel(k) || !/^0(\.0+)?$/.test(String(a.usd)) || (a.ev || []).some((e) => /^vendor/.test(String(e.src || ''))));
    if (channels[key]) channels[key] = { ...channels[key], atoms: [...channels[key].atoms, ...atoms] }; else channels[key] = { ...ch, atoms };
  }
  return { ...prev, channels };
}

const plainMod = (d) => !d.mod?.batch && (d.mod?.svc || 'standard') === 'standard' && (d.mod?.geo || 'global') === 'global';
/**
 * The vendor states a long-context boundary but its rates above it are not machine-readable (client-side toggle).
 * Secondary sources that publish a tier at exactly that boundary, and whose rate below it equals the vendor's own,
 * supply the rate above it. Labelled as secondary (CORROBORATED_SECONDARY with two independent sources, otherwise
 * SECONDARY_SINGLE, which never decides a bill verdict without opt-in) and marked derived; never VERIFIED, and it does
 * not change the channel status. A vendor-published Long rate replaces it.
 */
function addSecondaryLongTier(fresh, recs, tierEvidence, channel, ev) {
  const thresholds = [...new Set((tierEvidence || []).filter((t) => t.rates_published === false && t.channel === channel).map((t) => String(t.threshold)))];
  for (const T of thresholds) for (const dim of ['input', 'output', 'cache_read']) {
    const short = fresh.find((f) => f.dim === dim && !f.tier && plainMod(f) && LEDGER_GRADE.has(f.status));
    if (!short || fresh.some((f) => f.dim === dim && plainMod(f) && f.tier?.gt != null)) continue;
    const evs = [];
    for (const r of recs) {
      if (isAuthoritativeFor(r, channel)) continue;
      const dims = (r.dims || []).filter((d) => d.dim === dim && plainMod(d));
      const lo = dims.find((d) => !d.tier || (d.tier.gt == null && String(d.tier.lte) === T));
      const hi = dims.find((d) => d.tier && String(d.tier.gt) === T && d.tier.lte == null);
      if (lo && hi && agrees(lo.usd, short.usd)) evs.push({ ...ev(r, hi.usd), via: r.channel });
    }
    if (!evs.length) continue;
    const groups = []; for (const e of evs) { const g = groups.find((x) => agrees(x[0].usd, e.usd)); g ? g.push(e) : groups.push([e]); }
    groups.sort((a, b) => b.length - a.length);
    if (groups.length > 1 && new Set(groups[0].map((e) => e.src)).size <= new Set(groups[1].map((e) => e.src)).size) continue; // sources disagree
    const srcCount = new Set(groups[0].map((e) => e.src)).size;
    fresh.push({ dim, usd: groups[0][0].usd, tier: { basis: 'prompt_tokens', gt: T, lte: null }, mod: { ...short.mod },
      status: srcCount >= 2 ? 'CORROBORATED_SECONDARY' : 'SECONDARY_SINGLE', derived: 'LONG_CONTEXT_FROM_SECONDARY', ev: groups[0].slice(0, 8) });
  }
}

export function consolidate(observations, previous = {}, now = new Date().toISOString()) {
  const health = observations.map((o) => ({ source: o.source, kind: o.kind, url: o.final_url || o.url, ok: !!o.ok, error: o.error || null,
    records: o.records?.length || 0, retrieved_at: o.retrieved_at, sha256: o.sha256 || null, extract_sha256: o.extract_sha256 || null, rendered: !!o.rendered,
    ...(o.long_context_probe ? { long_context_probe: o.long_context_probe } : {}) }));
  const failedSources = new Set(observations.filter((o) => !o.ok).map((o) => o.source));
  const records = [];
  for (const o of observations) if (o.ok) for (const r of o.records || []) {
    if (!r.model_id) continue;
    const dims = zeroPolicy(r, o.kind);
    if (!dims.length && (r.dims || []).length) continue;
    records.push({ ...r, dims, source: o.source, kind: o.kind, url: o.final_url || o.url, at: o.retrieved_at, sha: o.sha256 });
  }
  splitDatedVariants(records);
  const minCache = new Map(); const vendorMult = new Map();
  for (const o of observations) if (o.ok) {
    for (const m of o.min_cacheable || []) minCache.set(m.model_id, { value: m.value, source: o.final_url || o.url, retrieved_at: o.retrieved_at, sha256: o.sha256 });
    for (const g of o.vendor_multipliers || []) { const v = o.source.split(':')[1]; if (!vendorMult.has(v)) vendorMult.set(v, []); vendorMult.get(v).push({ ...g, url: o.final_url || o.url, at: o.retrieved_at, sha: o.sha256 }); }
  }
  const byModel = groupBy(records, (r) => r.model_id);
  const models = {}; const changes = []; const discrepancies = [];
  const ids = new Set([...byModel.keys(), ...Object.keys(previous)]);
  for (const id of ids) {
    const recs = byModel.get(id) || [];
    // The vendor is the canonical id prefix (canonicalId already resolved it), so it does not depend on which source's
    // record happens to come first and cannot flip between runs (a flip left last run's vendor:<old> channel mislabelled).
    const prevRaw = previous[id] || null;
    const vendor = (id.includes('/') ? id.split('/')[0] : null) || recs.find((r) => r.vendor)?.vendor || prevRaw?.vendor || canonicalVendor(id);
    const prev = sanitizePrev(prevRaw, vendor);
    for (const r of recs) { const m = /^vendor:(.+)$/.exec(r.channel || ''); if (m && m[1] !== vendor) r.channel = `host:${m[1]}`; }
    const nameOrder = ['vendor_page', 'vendor_api', 'router', 'dataset', 'benchmark'];
    const named = recs.filter((r) => r.name).sort((a, b) => nameOrder.indexOf(a.kind) - nameOrder.indexOf(b.kind));
    const ctxRec = recs.filter((r) => r.context_window).sort((a, b) => nameOrder.indexOf(a.kind) - nameOrder.indexOf(b.kind));
    const first_seen = { ...(prev?.first_seen || {}) };
    for (const r of recs) if (!first_seen[r.source]) first_seen[r.source] = now;
    const doc = {
      id, vendor, name: cleanName(named[0]?.name || prev?.name || id.split('/').pop(), vendor) || id.split('/').pop(),
      aliases: [...new Set([...(prev?.aliases || []), ...recs.map((r) => r.raw_id), ...recs.flatMap((r) => r.aliases || [])])].slice(0, 40),
      context_window: ctxRec[0]?.context_window || prev?.context_window || null,
      max_output: recs.find((r) => r.max_output)?.max_output || prev?.max_output || null,
      release_date: pickReleaseDate(id, recs) || prev?.release_date || null,
      modalities: recs.find((r) => r.modalities?.input)?.modalities || prev?.modalities || null,
      quality: recs.find((r) => r.quality)?.quality || prev?.quality || null,
      first_seen, sources: [...new Set(recs.map((r) => r.source))].sort(),
      min_cacheable_tokens: minCache.get(id) || prev?.min_cacheable_tokens || null,
      tier_evidence: [], channels: {}, updated_at: now,
      // Vendor free tier: from this run's vendor page; carried forward (with its last confirmation) only when that page failed.
      ...(() => {
        const ft = recs.find((r) => r.free_tier && r.kind === 'vendor_page');
        if (ft) return { vendor_free_tier: { ...ft.free_tier, source: ft.source, url: ft.url, confirmed_at: ft.at, since: prev?.vendor_free_tier?.since || first_seen[ft.source] || ft.at } };
        const pv = prev?.vendor_free_tier;
        return pv && failedSources.has(pv.source) ? { vendor_free_tier: { ...pv, carried_forward: 'SOURCE_OUTAGE' } } : {};
      })(),
      ...((recs.find((r) => r.expiration_date && !isFreeChannel(r.channel))?.expiration_date || prev?.expiration_date) ? { expiration_date: recs.find((r) => r.expiration_date && !isFreeChannel(r.channel))?.expiration_date || prev.expiration_date } : {}),
    };
    const legacy = [...new Set(recs.flatMap((r) => r.legacy_names || []))];
    if (legacy.length) doc.legacy_names = legacy;
    const tiers = new Map();
    for (const r of recs) for (const d of r.dims || []) if (d.tier?.gt) tiers.set(`${r.source}|${d.tier.gt}`, { source: r.source, channel: r.channel, threshold: d.tier.gt });
    // Boundaries the vendor states without published rates above them (prices above stay unverified).
    for (const r of recs) for (const t of r.tier_thresholds_unpriced || []) tiers.set(`${r.source}|${t}`, { source: r.source, channel: r.channel, threshold: t, rates_published: false });
    doc.tier_evidence = [...tiers.values()];
    // ---- per channel quorum ----
    const channelIds = new Set([...recs.map((r) => r.channel).filter(Boolean), ...Object.keys(prev?.channels || {})]);
    for (const channel of channelIds) {
      const chRecs = recs.filter((r) => r.channel === channel);
      const authRecs = chRecs.filter((r) => isAuthoritativeFor(r, channel));
      const secRecs = [...chRecs.filter((r) => !isAuthoritativeFor(r, channel)),
        ...(channel.startsWith('vendor:') ? recs.filter((r) => r.passthrough && r.channel?.startsWith('router:')) : [])];
      const fresh = [];
      const ev = (r, usd) => ({ src: r.source, usd, url: r.url, at: r.at, sha: r.sha });
      const authByKey = new Map();
      for (const r of authRecs) for (const d of r.dims) { const k = keyOf(d); if (!authByKey.has(k)) authByKey.set(k, { atom: d, evs: [] }); authByKey.get(k).evs.push(ev(r, d.usd)); }
      for (const [k, entry] of authByKey) {
        let { atom, evs } = entry;
        let authValues = new Set(evs.map((e) => e.usd));
        const sec = secRecs.flatMap((r) => r.dims.filter((d) => keyOf(d, true) === keyOf(atom, true) && ttlCompatible(d, atom)).map((d) => ev(r, d.usd)));
        // One vendor page yielding several values for the same key is an extraction ambiguity (e.g. tier tabs the parser
        // could not tell apart), not a vendor disagreement. Keep the one value independent sources confirm; otherwise CONFLICT.
        if (authValues.size > 1 && new Set(evs.map((e) => e.src)).size === 1) {
          const backed = [...authValues].filter((v) => sec.some((e) => agrees(e.usd, v)));
          if (backed.length === 1) {
            discrepancies.push({ model: id, channel, key: k, reason: 'VENDOR_PAGE_AMBIGUOUS', values: [...authValues], kept: backed[0], at: now });
            atom = { ...atom, usd: backed[0], resolved: 'VENDOR_PAGE_AMBIGUOUS' }; evs = evs.filter((e) => e.usd === backed[0]); authValues = new Set([backed[0]]);
          }
        }
        const agree = sec.filter((e) => agrees(e.usd, atom.usd)), disagree = sec.filter((e) => !agrees(e.usd, atom.usd));
        let status = authValues.size > 1 ? 'CONFLICT' : agree.length ? 'VERIFIED' : 'AUTHORITATIVE_SINGLE';
        if (status !== 'CONFLICT' && !agree.length && new Set(disagree.map((e) => e.src)).size >= 2 && disagree.every((e) => agrees(e.usd, disagree[0].usd))) { // two independent sources, not one source listed twice
          status = 'CONFLICT'; discrepancies.push({ model: id, channel, key: k, authoritative: atom.usd, secondary: disagree.map((e) => [e.src, e.usd]), at: now });
        }
        fresh.push({ ...atom, status, ev: [...evs, ...agree, ...disagree.map((e) => ({ ...e, disagrees: true }))] });
      }
      // secondary-only keys, skipped when an authoritative atom already prices that dimension family
      const secByKey = new Map();
      for (const r of chRecs.filter((x) => !isAuthoritativeFor(x, channel))) for (const d of r.dims) {
        if (fresh.some((f) => sameDimFamily(f, d))) continue;
        const k = keyOf(d); if (!secByKey.has(k)) secByKey.set(k, { atom: d, evs: [] }); secByKey.get(k).evs.push(ev(r, d.usd));
      }
      for (const [k, { atom, evs }] of secByKey) {
        const groups = []; for (const e of evs) { const g = groups.find((x) => agrees(x[0].usd, e.usd)); g ? g.push(e) : groups.push([e]); }
        groups.sort((a, b) => b.length - a.length);
        const srcCount = new Set(groups[0].map((e) => e.src)).size;
        let status = groups.length === 1 ? (srcCount >= 2 ? 'CORROBORATED_SECONDARY' : 'SECONDARY_SINGLE') : groups[0].length > groups[1].length && srcCount >= 2 ? 'CORROBORATED_SECONDARY' : 'CONFLICT';
        if (status === 'CONFLICT') discrepancies.push({ model: id, channel, key: k, values: evs.map((e) => [e.src, e.usd]), at: now });
        fresh.push({ ...atom, usd: groups[0][0].usd, status, ev: evs });
      }
      if (channel === `vendor:${vendor}`) addSecondaryLongTier(fresh, recs, doc.tier_evidence, channel, ev);
      // ---- merge with history ----
      const prevCh = prev?.channels?.[channel];
      const prevAtoms = prevCh?.atoms || [];
      const contributedBefore = new Set(prevAtoms.flatMap((a) => (a.ev || []).map((e) => e.src)));
      const outage = !chRecs.length && [...contributedBefore].some((s) => failedSources.has(s));
      if (!chRecs.length) { if (prevCh) doc.channels[channel] = { ...prevCh, carried_forward: outage ? 'SOURCE_OUTAGE' : 'NOT_LISTED_THIS_RUN' }; continue; }
      const atoms = prevAtoms.filter((a) => a.to != null).slice(-HISTORY_CAP);
      const prevCurrent = new Map(prevAtoms.filter((a) => a.to == null).map((a) => [keyOf(a), a]));
      for (const f of fresh) {
        const k = keyOf(f); const old = prevCurrent.get(k); prevCurrent.delete(k);
        if (old && old.usd === f.usd) { const kept = { ...old, status: f.status, ev: f.ev.slice(0, 8), ...(f.valid_until ? { valid_until: f.valid_until, promo_excerpt: f.promo_excerpt } : {}) }; if (f.derived) kept.derived = f.derived; else delete kept.derived; atoms.push(kept); continue; }
        if (old && old.usd !== f.usd) {
          const big = (() => { const a = parseRate(old.usd), b = parseRate(f.usd); return a > 0n && absBig(b - a) * 100n > a * 60n; })();
          if (big && !LEDGER_GRADE.has(f.status)) { // hold the previous value until an authoritative source confirms a >60 % move
            atoms.push({ ...old }); atoms.push({ ...f, from: now, to: null, status: 'NEEDS_REVIEW', reason: 'LARGE_MOVE_UNCONFIRMED', ev: f.ev.slice(0, 8) });
            discrepancies.push({ model: id, channel, key: k, previous: old.usd, proposed: f.usd, at: now, reason: 'LARGE_MOVE_UNCONFIRMED' });
            continue;
          }
          atoms.push({ ...old, to: now });
          changes.push({ model: id, channel, dim: f.dim, tier: f.tier, mod: f.mod, old: old.usd, new: f.usd, at: now, status: f.status, sources: [...new Set(f.ev.map((e) => e.src))] });
        } else if (!old && prevCh) changes.push({ model: id, channel, dim: f.dim, tier: f.tier, mod: f.mod, old: null, new: f.usd, at: now, status: f.status, sources: [...new Set(f.ev.map((e) => e.src))] });
        atoms.push({ ...f, from: old ? now : (prevCh ? now : now), to: null, ev: f.ev.slice(0, 8) });
      }
      for (const [, gone] of prevCurrent) atoms.push({ ...gone, to: now, closed_reason: 'NO_LONGER_PUBLISHED' });
      const writePremium = authRecs.find((r) => r.write_premium === false) ? false : chRecs.find((r) => r.write_premium === false) && !atoms.some((a) => a.dim === 'cache_write' && a.to == null) ? false : undefined;
      if (channel.startsWith('vendor:') && vendorMult.has(vendor) && authRecs.length) {
        for (const g of vendorMult.get(vendor)) atoms.push({ dim: 'geo_multiplier', mult: g.mult, usd: null, tier: null, mod: { batch: false, geo: g.geo, ttl: null, svc: 'standard' },
          from: atoms.find((a) => a.dim === 'geo_multiplier' && a.mod?.geo === g.geo)?.from || now, to: null, status: 'AUTHORITATIVE_SINGLE', scope_excerpt: g.excerpt, ev: [{ src: `vendor:${vendor}`, usd: g.mult, url: g.url, at: g.at, sha: g.sha }] });
      }
      gateChannel(atoms, channel);
      const cur = atoms.filter((a) => a.to == null && a.dim !== 'geo_multiplier');
      const statuses = cur.map((a) => a.status);
      const status = statuses.length ? statuses.sort((a, b) => (STATUS_RANK[a] ?? 5) - (STATUS_RANK[b] ?? 5)).find((s) => s !== 'REJECTED' && s !== 'NEEDS_REVIEW') || 'REJECTED' : 'EMPTY';
      // channel status = weakest ledger-relevant core dimension (input/output) status
      const core = cur.filter((a) => (a.dim === 'input' || a.dim === 'output') && !a.mod?.batch && (a.mod?.svc || 'standard') === 'standard' && !a.derived);
      const coreStatus = core.length ? core.map((a) => a.status).sort((a, b) => (STATUS_RANK[b] ?? 5) - (STATUS_RANK[a] ?? 5))[0] : status;
      const peak = authRecs.find((r) => r.peak_schedule)?.peak_schedule;
      doc.channels[channel] = { status: coreStatus, write_premium: writePremium, atoms: dedupeHistory(atoms), retrieved_at: now, ...(peak ? { peak_schedule: peak } : {}) };
    }
    const chStatuses = Object.values(doc.channels).map((c) => c.status);
    doc.best_status = chStatuses.sort((a, b) => (STATUS_RANK[a] ?? 5) - (STATUS_RANK[b] ?? 5))[0] || 'DISCOVERED';
    if (!Object.keys(doc.channels).length && !recs.some((r) => r.discovery) && !prev) continue;
    models[id] = doc;
  }
  // Time-of-day prices (DeepSeek peak / off-peak): a router or host showing the vendor's other current rate is the
  // schedule, not a price change. Flagged so feeds and briefs leave it out (the raw change stays in changes:recent).
  // Dated snapshots and aliases (deepseek-pro-latest, -0813) have no vendor channel of their own, so the pairs are
  // collected per vendor and dimension from every model whose vendor channel carries a schedule.
  const peakPairs = new Set();
  for (const d of Object.values(models)) {
    const v = d?.channels?.[`vendor:${d.vendor}`]; if (!v?.peak_schedule) continue;
    const cur = (v.atoms || []).filter((a) => a.to == null && !a.mod?.batch && !a.tier);
    for (const a of cur) for (const b of cur) if (a !== b && a.dim === b.dim && a.mod?.svc !== b.mod?.svc) peakPairs.add(`${d.vendor}|${a.dim}|${a.usd}|${b.usd}`);
  }
  if (peakPairs.size) for (const c of changes) {
    const d = models[c.model]; if (!d || c.old == null || c.new == null || c.tier) continue;
    if (peakPairs.has(`${d.vendor}|${c.dim}|${c.old}|${c.new}`)) c.time_of_day = true;
  }
  // Retired names the vendor still accepts and bills as a current model: their vendor channel is the current model's.
  for (const d of Object.values(models)) {
    const vkey = `vendor:${d.vendor}`, vch = d.channels?.[vkey];
    if (!d.legacy_names || !vch) continue;
    for (const name of d.legacy_names) {
      const lid = canonicalId(name, d.vendor); if (!lid || lid === d.id) continue;
      if (!d.aliases.includes(name)) d.aliases.push(name);
      const L = models[lid]; if (!L) continue;
      const old = L.channels?.[vkey];
      L.billed_as = d.id;
      L.channels = { ...L.channels, [vkey]: { ...vch, legacy_billed_as: d.id,
        atoms: [...(old?.atoms || []).filter((a) => a.to != null), ...vch.atoms.filter((a) => a.to == null).map((a) => ({ ...a, derived: a.derived || 'LEGACY_NAME_BILLED_AS' }))] } };
      L.best_status = vch.status;
    }
  }
  // Vendors whose pricing page lists every model they sell: a model of that vendor missing from a healthy page is
  // flagged, so a stale secondary price (e.g. a retired alias) is not taken as current.
  const okPages = new Set(observations.filter((o) => o.ok && o.kind === 'vendor_page').map((o) => o.source.split(':')[1]));
  for (const d of Object.values(models)) {
    if (!COMPLETE_VENDOR_PAGES.has(d.vendor) || !okPages.has(d.vendor) || d.billed_as) { if (d.vendor_unlisted && okPages.has(d.vendor)) delete d.vendor_unlisted; continue; }
    const listed = (d.sources || []).some((s) => s.startsWith(`vendor:${d.vendor}:pricing`));
    if (!listed) d.vendor_unlisted = { since: d.vendor_unlisted?.since || now, note: 'Not on the vendor pricing page; prices below come from secondary sources and may be outdated.' };
    else delete d.vendor_unlisted;
  }
  // Dated vendor announcements from healthy vendor pages, with their source (never applied to prices).
  const notices = observations.filter((o) => o.ok && o.kind === 'vendor_page').flatMap((o) => (o.vendor_notices || []).map((n) => ({ ...n, url: o.final_url || o.url, seen_at: o.retrieved_at })));
  return { models, changes, discrepancies, health, notices };
}

function dedupeHistory(atoms) {
  const seen = new Set(); const out = [];
  for (const a of atoms) { const k = keyOf(a) + '|' + a.from + '|' + (a.to ?? '') + '|' + a.usd; if (seen.has(k)) continue; seen.add(k); out.push(a); }
  return out;
}

// ---------- derived documents ----------
export function headline(doc) {
  const chs = Object.keys(doc.channels || {});
  const paid = chs.filter((c) => !isFreeChannel(c));
  const pref = [`vendor:${doc.vendor}`, ...paid.filter((c) => LEDGER_GRADE.has(doc.channels[c].status)), ...paid];
  const ch = pref.find((c) => doc.channels[c]);
  if (!ch) return { ch: null, h: null, tiered: false };
  const cur = (doc.channels[ch].atoms || []).filter((a) => a.to == null && !a.mod?.batch && (a.mod?.geo || 'global') === 'global' && (a.mod?.svc || 'standard') === 'standard' && !['REJECTED', 'CONFLICT', 'NEEDS_REVIEW'].includes(a.status));
  const base = (dim, ttl) => cur.find((a) => a.dim === dim && !a.tier?.gt && (ttl === undefined || (a.mod?.ttl ?? null) === ttl || ttl === 'any'))?.usd ?? null;
  return { ch, status: doc.channels[ch].status, tiered: cur.some((a) => a.tier?.gt || a.tier?.lte) || (doc.tier_evidence || []).length > 0,
    h: { input: base('input'), output: base('output'), cache_read: base('cache_read'), cache_write: base('cache_write', '5m') ?? base('cache_write', null) ?? base('cache_write', 'any') } };
}

export function indexEntry(doc) {
  const hl = headline(doc);
  const nSrc = (doc.sources || []).length, nCh = Object.keys(doc.channels || {}).length;
  return { id: doc.id, vendor: doc.vendor, name: doc.name, aliases: (doc.aliases || []).slice(0, 8), ctx: doc.context_window, mo: doc.max_output,
    rel: doc.release_date?.value ?? null, st: doc.best_status, ch: hl.ch, chs: nCh, h: hl.h, tiered: hl.tiered,
    q: doc.quality?.intelligence_index ?? null, pop: nSrc * 2 + Math.min(nCh, 10) + (doc.quality ? 3 : 0),
    fs: Object.values(doc.first_seen || {}).sort()[0] || null, upd: doc.updated_at };
}

/** Vendor-first discovery radar: first sighting per source and how far the vendor's own listing led aggregators. */
/** Time of the ledger's first collection: models first seen then were already on the market, not new. */
export function ledgerGenesis(models) {
  let g = Infinity;
  for (const d of Object.values(models)) for (const t of Object.values(d.first_seen || {})) { const x = Date.parse(t); if (x < g) g = x; }
  return Number.isFinite(g) ? g : null;
}
const LAUNCH_WINDOW_MS = 6 * 3600e3;
export function radar(models, now, days = 30) {
  const cutoff = Date.parse(now) - days * 86400e3; const out = [];
  const genesis = ledgerGenesis(models);
  for (const d of Object.values(models)) {
    const fs = d.first_seen || {}; const times = Object.values(fs).map(Date.parse).filter(Number.isFinite);
    if (!times.length) continue;
    // Present at the first collection: only the vendor's release date can say whether it is new.
    if (genesis !== null && Math.min(...times) - genesis < LAUNCH_WINDOW_MS) {
      const rel = Date.parse(`${d.release_date?.value || ''}T00:00:00Z`);
      if (!Number.isFinite(rel) || rel < cutoff) continue;
      out.push({ id: d.id, vendor: d.vendor, name: d.name, first_seen_at: new Date(rel).toISOString(), first_seen_by: 'release_date', vendor_first_seen_at: null, aggregator_first_seen_at: null,
        vendor_lead_hours: null, priced: Object.values(d.channels || {}).some((c) => LEDGER_GRADE.has(c.status)), status: d.best_status, context_window: d.context_window, before_ledger: true });
      continue;
    }
    if (Math.min(...times) < cutoff) continue;
    const vendorT = Object.entries(fs).filter(([s]) => s.startsWith('vendor')).map(([, t]) => Date.parse(t));
    const aggT = Object.entries(fs).filter(([s]) => !s.startsWith('vendor')).map(([, t]) => Date.parse(t));
    const v = vendorT.length ? Math.min(...vendorT) : null, a = aggT.length ? Math.min(...aggT) : null;
    out.push({ id: d.id, vendor: d.vendor, name: d.name, first_seen_at: new Date(Math.min(...times)).toISOString(), first_seen_by: Object.entries(fs).sort((x, y) => Date.parse(x[1]) - Date.parse(y[1]))[0][0],
      vendor_first_seen_at: v ? new Date(v).toISOString() : null, aggregator_first_seen_at: a ? new Date(a).toISOString() : null,
      vendor_lead_hours: v && a ? Math.round((a - v) / 36e5) : null, priced: Object.values(d.channels || {}).some((c) => LEDGER_GRADE.has(c.status)), status: d.best_status, context_window: d.context_window });
  }
  return out.sort((x, y) => Date.parse(y.first_seen_at) - Date.parse(x.first_seen_at));
}

export function facts(models, health, { now, tools = [], dualNode = {} } = {}) {
  const docs = Object.values(models);
  // Bucket each model by its best *non-free-channel* status, the same exclusion models_ledger_grade below
  // applies -- otherwise a model graded only via a free channel (e.g. router:openrouter-free) inflates this
  // breakdown's VERIFIED/AUTHORITATIVE_SINGLE rows past the stricter header count, and the two numbers drift.
  const byStatus = {};
  for (const d of docs) {
    const paid = Object.entries(d.channels || {}).filter(([k]) => !isFreeChannel(k)).map(([, c]) => c.status);
    const status = paid.length ? paid.sort((a, b) => (STATUS_RANK[a] ?? 5) - (STATUS_RANK[b] ?? 5))[0] : d.best_status;
    byStatus[status] = (byStatus[status] || 0) + 1;
  }
  const vendors = new Set(docs.map((d) => d.vendor)); const channels = new Set(docs.flatMap((d) => Object.keys(d.channels || {})));
  let atomsCurrent = 0, atomsHistory = 0, tiered = 0;
  for (const d of docs) { let t = false; for (const c of Object.values(d.channels || {})) for (const a of c.atoms || []) { if (a.to == null) atomsCurrent++; else atomsHistory++; if (a.tier?.gt || a.tier?.lte) t = true; } if (t) tiered++; }
  const ledgerGrade = docs.filter((d) => Object.entries(d.channels || {}).some(([k, c]) => !isFreeChannel(k) && LEDGER_GRADE.has(c.status))).length;
  return { generated_at: now, data_epoch: now, models_total: docs.length, models_ledger_grade: ledgerGrade, models_by_status: byStatus,
    models_with_tiers: tiered, vendors: vendors.size, channels: channels.size, atoms_current: atomsCurrent, atoms_history: atomsHistory,
    sources: health.filter((h) => h.error !== 'NOT_CONFIGURED').map((h) => ({ ...h, dual_node: dualNode[h.source] || 'SINGLE_NODE' })), sources_ok: health.filter((h) => h.ok).length, sources_total: health.filter((h) => h.error !== 'NOT_CONFIGURED').length, sources_not_configured: health.filter((h) => h.error === 'NOT_CONFIGURED').map((h) => h.source),
    tools_count: tools.length, tool_names: tools };
}

// ---------- free models ----------
const ZERO = /^0(\.0+)?$/;
const OR_BASE = 'https://openrouter.ai/api/v1';
/** The id the vendor's API expects ("gemini-2.5-flash-lite"), not the ledger's canonical id ("gemini-2-5-flash-lite"). */
export function nativeModelId(d) {
  const suffix = String(d.id).split('/').slice(1).join('/');
  const norm = (a) => a.toLowerCase().replace(/[._]/g, '-');
  return (d.aliases || []).find((a) => /^[a-z0-9][a-z0-9.\-]*$/i.test(a) && norm(a) === suffix) || suffix;
}
/** What a free model is for, so chat models are not mixed with speech, realtime or robotics endpoints. */
export function freeUseOf(d) {
  const t = `${d.id} ${d.name || ''}`.toLowerCase(), out = d.modalities?.output || [];
  if (/\btts\b|text-to-speech/.test(t) || (out.includes('audio') && !out.includes('text'))) return 'speech';
  if (/transcrib|whisper|\basr\b/.test(t)) return 'transcription';
  if (/\blive\b|native-audio|realtime|translate/.test(t)) return 'realtime';
  if (/robotics/.test(t)) return 'robotics';
  if (/embed/.test(t)) return 'embedding';
  if (/\b(image|imagen|veo|video|lyria)\b/.test(t) && !out.includes('text')) return 'media';
  return 'chat';
}

/** How to call a vendor's own free tier (OpenAI-compatible base URL where the vendor offers one). */
const VENDOR_FREE_CALL = {
  google: { provider: 'Google AI Studio', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', needs_key: 'Gemini API key from https://aistudio.google.com/api-keys (free, no billing)',
    limits: 'https://ai.google.dev/gemini-api/docs/rate-limits' },
};
/** How to call a free model on a channel: base URL + model id for routers, the source page otherwise. */
function callOf(doc, ch, srcUrl) {
  if (ch.startsWith('router:openrouter')) {
    const free = isFreeChannel(ch);
    const id = (doc.aliases || []).find((a) => (free ? FREE_ID.test(a) : !FREE_ID.test(a)) && a.includes('/') && !a.includes(' ')) || `${doc.id}${free ? ':free' : ''}`;
    return { provider: 'OpenRouter', base_url: OR_BASE, model: id, page: `https://openrouter.ai/${id}`, needs_key: 'OpenRouter API key (free account)' };
  }
  return { provider: ch.split(':')[1] || ch, base_url: null, model: doc.id, page: srcUrl || null, needs_key: null };
}

/**
 * Models that can be called for $0 per token right now (input and output both 0 on a current, non-conflicted channel),
 * plus free variants that dropped out of the latest collection within `endedDays`.
 */
export function freeModels(models, now, { endedDays = 30 } = {}) {
  const nowMs = Date.parse(now), active = [], ended = [];
  for (const d of Object.values(models || {})) for (const [ch, c] of Object.entries(d.channels || {})) {
    const cur = (c.atoms || []).filter((a) => a.to == null && !a.mod?.batch && (a.mod?.svc || 'standard') === 'standard' && !['CONFLICT', 'REJECTED', 'NEEDS_REVIEW'].includes(a.status));
    const inp = cur.find((a) => a.dim === 'input' && !a.tier?.gt), out = cur.find((a) => a.dim === 'output' && !a.tier?.gt);
    if (!inp || !out || !ZERO.test(String(inp.usd)) || !ZERO.test(String(out.usd))) continue;
    if (!isFreeChannel(ch) && !FREE_ID.test(d.id) && !cur.some((a) => (a.ev || []).some((e) => /^vendor|^openrouter/.test(String(e.src || ''))))) continue; // only free per its own source
    const ev = cur.flatMap((a) => a.ev || []).filter((e) => !e.disagrees);
    const lastAt = ev.map((e) => e.at).filter(Boolean).sort().pop() || c.retrieved_at || null;
    const until = [inp.valid_until, out.valid_until].filter(Boolean).sort()[0] || null;
    const row = { id: d.id, name: d.name, vendor: d.vendor, channel: ch, context_window: d.context_window ?? null,
      free_since: [inp.from, out.from].filter(Boolean).sort()[0] || null, last_confirmed_at: lastAt,
      valid_until: until, model_retires_at: d.expiration_date ?? null, use: freeUseOf(d), call: callOf(d, ch, ev.find((e) => e.url)?.url) };
    if (until && Date.parse(until) <= nowMs) { ended.push({ ...row, ended_at: until, reason: 'EXPIRED' }); continue; }
    if (c.carried_forward) {
      if (lastAt && nowMs - Date.parse(lastAt) <= endedDays * 86400e3) ended.push({ ...row, ended_at: lastAt, reason: c.carried_forward });
      continue;
    }
    active.push(row);
  }
  for (const d of Object.values(models || {})) {
    const ft = d.vendor_free_tier; if (!ft) continue;
    const call = VENDOR_FREE_CALL[d.vendor] || { provider: d.vendor, base_url: null, needs_key: null, limits: null };
    const use = freeUseOf(d);
    active.push({ id: d.id, name: d.name, vendor: d.vendor, channel: `vendor:${d.vendor}`, kind: 'vendor_free_tier', use, context_window: d.context_window ?? null,
      free_since: ft.since || null, last_confirmed_at: ft.confirmed_at || null, valid_until: null, model_retires_at: d.expiration_date ?? null,
      used_to_improve_products: ft.used_to_improve_products ?? null, carried_forward: ft.carried_forward || null,
      // The OpenAI-compatible base URL serves chat models only; speech, realtime and robotics models link to the vendor page.
      call: { provider: call.provider, base_url: use === 'chat' ? call.base_url : null, model: nativeModelId(d), page: ft.url || null, needs_key: call.needs_key, limits: call.limits } });
  }
  const byNew = (a, b) => String(b.free_since || '').localeCompare(String(a.free_since || '')) || a.id.localeCompare(b.id);
  const chatFirst = (a, b) => (a.use === 'chat' ? 0 : 1) - (b.use === 'chat' ? 0 : 1) || (a.kind === 'vendor_free_tier' ? 0 : 1) - (b.kind === 'vendor_free_tier' ? 0 : 1) || byNew(a, b);
  return { generated_at: now, active: active.sort(chatFirst), ended: ended.sort((a, b) => String(b.ended_at).localeCompare(String(a.ended_at))),
    note: 'Free per the listing source at the time shown. Free variants and vendor free tiers carry provider rate limits, may use your content to improve the provider’s products (see used_to_improve_products) and can be withdrawn without notice.' };
}
