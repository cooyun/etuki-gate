// Monthly LLM API price index computed from the ledger: price moves on vendor-published rate cards, new models,
// vendor lead time over aggregators and cache-read discounts. Pure: inputs are the ledger's own documents.

const LEDGER = new Set(['VERIFIED', 'AUTHORITATIVE_SINGLE']);
export const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round = (n, d = 1) => (n === null || !Number.isFinite(n) ? null : Number(n.toFixed(d)));

export function monthRange(month) {
  const m = MONTH_RE.exec(String(month || ''));
  if (!m) return null;
  const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, 1), end = Date.UTC(Number(m[1]), Number(m[2]), 1);
  return { start, end };
}

/** Months (YYYY-MM, newest first) that have at least one recorded vendor-published change or new model. */
export function availableMonths(changes = [], radar = [], now = Date.now()) {
  const set = new Set();
  for (const c of changes) if (LEDGER.has(c.status) && c.at) set.add(String(c.at).slice(0, 7));
  for (const r of radar) if (r.first_seen_at) set.add(String(r.first_seen_at).slice(0, 7));
  set.add(new Date(now).toISOString().slice(0, 7));
  return [...set].filter((m) => MONTH_RE.test(m)).sort().reverse();
}

/**
 * @param month YYYY-MM
 * @param changes ledger changes:recent ({model, channel, dim, old, new, at, status, sources, mod, tier})
 * @param rows vendor-priced index entries ({id, name, vendor, h: {input, cache_read}})
 * @param radar ledger radar ({id, name, vendor, first_seen_at, vendor_lead_hours, priced})
 */
export function priceIndex(month, { changes = [], rows = [], radar = [], dataEpoch = null } = {}) {
  const r = monthRange(month);
  if (!r) return null;
  const inMonth = (t) => { const x = Date.parse(t); return Number.isFinite(x) && x >= r.start && x < r.end; };
  const moves = changes.filter((c) => LEDGER.has(c.status) && inMonth(c.at) && c.old != null && c.new != null && Number(c.old) > 0)
    .map((c) => ({ ...c, pct: (Number(c.new) / Number(c.old) - 1) * 100 }));
  const added = changes.filter((c) => LEDGER.has(c.status) && inMonth(c.at) && c.old == null).length;
  const cuts = moves.filter((c) => c.pct < 0), rises = moves.filter((c) => c.pct > 0);
  const byVendor = new Map();
  for (const c of moves) { const v = String(c.model).split('/')[0]; const e = byVendor.get(v) || { vendor: v, moves: 0, cuts: 0, rises: 0, models: new Set() }; e.moves++; c.pct < 0 ? e.cuts++ : e.rises++; e.models.add(c.model); byVendor.set(v, e); }
  const newModels = radar.filter((x) => inMonth(x.first_seen_at));
  const leads = newModels.map((x) => x.vendor_lead_hours).filter((h) => typeof h === 'number' && Number.isFinite(h));
  const cacheRatios = new Map();
  for (const e of rows) {
    const i = Number(e?.h?.input), c = Number(e?.h?.cache_read);
    if (!(i > 0) || !(c >= 0) || e?.h?.cache_read == null) continue;
    if (!cacheRatios.has(e.vendor)) cacheRatios.set(e.vendor, []);
    cacheRatios.get(e.vendor).push(c / i);
  }
  return {
    month, data_epoch: dataEpoch,
    price_moves: moves.length, cuts: cuts.length, rises: rises.length, new_price_lines: added,
    median_change_pct: round(median(moves.map((c) => c.pct))),
    models_repriced: new Set(moves.map((c) => c.model)).size,
    by_vendor: [...byVendor.values()].map((e) => ({ vendor: e.vendor, moves: e.moves, cuts: e.cuts, rises: e.rises, models: e.models.size })).sort((a, b) => b.moves - a.moves),
    largest_moves: [...moves].sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 10)
      .map((c) => ({ model: c.model, channel: c.channel, dim: c.dim, svc: c.mod?.svc || 'standard', old: c.old, new: c.new, pct: round(c.pct), at: c.at, sources: c.sources || [] })),
    new_models: newModels.length, new_models_vendor_priced: newModels.filter((x) => x.priced).length,
    new_model_list: newModels.slice(0, 20).map((x) => ({ id: x.id, name: x.name, vendor: x.vendor, first_seen_at: x.first_seen_at, priced: !!x.priced })),
    vendor_lead_hours_median: round(median(leads)), vendor_lead_samples: leads.length,
    cache_read_discount: [...cacheRatios.entries()].filter(([, xs]) => xs.length >= 2)
      .map(([vendor, xs]) => ({ vendor, models: xs.length, median_cache_read_pct_of_input: round(median(xs) * 100) }))
      .sort((a, b) => a.median_cache_read_pct_of_input - b.median_cache_read_pct_of_input),
  };
}

/** Article draft (Markdown) for a newsletter or blog post; every number links back to its ledger source. */
export function indexMarkdown(ix, { site = 'https://www.etuki.com' } = {}) {
  if (!ix) return '';
  const pct = (n) => (n === null ? 'n/a' : `${n > 0 ? '+' : ''}${n}%`);
  const lines = [
    `# LLM API Price Index — ${ix.month}`, '',
    `Source: Etuki ledger (${site}/reports/${ix.month}), data epoch ${ix.data_epoch || 'n/a'}. Only changes on vendor-published rate cards are counted.`, '',
    '## Headline', '',
    `- ${ix.price_moves} price changes on ${ix.models_repriced} models: ${ix.cuts} cuts, ${ix.rises} increases (median ${pct(ix.median_change_pct)}).`,
    `- ${ix.new_price_lines} new price lines published.`,
    `- ${ix.new_models} new models first seen; ${ix.new_models_vendor_priced} already have a vendor-published price.`,
    ix.vendor_lead_hours_median === null ? '- Vendor lead time over aggregators: not enough samples this month.'
      : `- Vendors listed new models a median ${ix.vendor_lead_hours_median} h before aggregators (${ix.vendor_lead_samples} models).`, '',
  ];
  if (ix.by_vendor.length) lines.push('## Changes by vendor', '', '| Vendor | Changes | Cuts | Increases | Models |', '|---|---:|---:|---:|---:|',
    ...ix.by_vendor.map((v) => `| ${v.vendor} | ${v.moves} | ${v.cuts} | ${v.rises} | ${v.models} |`), '');
  if (ix.largest_moves.length) lines.push('## Largest moves', '',
    ...ix.largest_moves.map((c) => `- [${c.model}](${site}/models/${c.model}) ${c.dim}${c.svc !== 'standard' ? ` (${c.svc})` : ''}: $${c.old} → $${c.new} per 1M (${pct(c.pct)}), ${String(c.at).slice(0, 10)}`), '');
  if (ix.cache_read_discount.length) lines.push('## Cache-read price as % of input (current rate cards)', '', '| Vendor | Models | Median |', '|---|---:|---:|',
    ...ix.cache_read_discount.map((v) => `| ${v.vendor} | ${v.models} | ${v.median_cache_read_pct_of_input}% |`), '');
  lines.push('## Method', '', `Prices are collected every 6 hours from vendor pricing pages and checked against public datasets (${site}/methodology). The full signed dataset: ${site}/data.`, '');
  return lines.join('\n');
}
