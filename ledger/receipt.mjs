// Receipt pricing for clients that hold ledger documents locally (browser bill uploader, VS Code extension, self-hosted gate).
// Same kernel as the website and the MCP server. Result shape matches the old financial-meter so existing UIs keep working.
import { priceUsage, normalizeUsage } from './kernel.mjs';
import { parseUsd30, usd30 } from './decimal.mjs';
import { resolveModel } from './resolve.mjs';

export const MIN_CONFIDENCE = 0.9;
export const LEDGER_VENDOR_BASE = 'https://www.etuki.com/api/v1/ledger/vendor/';

/** snapshot: { last_synced_utc, models: [slim model docs with channels] } as served by /api/v1/ledger/vendor/{vendor}. */
export function createLedgerMeter() {
  const indexes = new WeakMap();
  const index = (snapshot) => {
    let ix = indexes.get(snapshot);
    if (!ix) {
      const models = Array.isArray(snapshot?.models) ? snapshot.models.filter((m) => m && typeof m.id === 'string' && m.channels) : [];
      ix = { byId: new Map(models.map((m) => [m.id, m])), rows: models.map((m) => ({ id: m.id, name: m.name, vendor: m.vendor, aliases: m.aliases || [] })) };
      indexes.set(snapshot, ix);
    }
    return ix;
  };

  /** @param {any} model @param {any} channel @param {any} _feed @param {any} snapshot @returns {any} */
  function selectRateCard(model, channel, _feed, snapshot) {
    if (!model || typeof model !== 'string' || !snapshot) return null;
    const ix = index(snapshot);
    let doc = ix.byId.get(model) || null;
    if (!doc && ix.rows.length) {
      const r = resolveModel(model, ix.rows);
      if (r?.match && (r.confidence ?? 0) >= MIN_CONFIDENCE) doc = ix.byId.get(r.match.id) || null;
    }
    if (!doc) return null;
    const ch = channel && doc.channels[channel] ? channel : `vendor:${doc.vendor}`;
    return doc.channels[ch] ? { model_id: model, channel: ch, doc, verified_at: snapshot.last_synced_utc ?? null } : null;
  }

  const count = (v) => (v === undefined ? 0n
    : (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || (typeof v === 'string' && /^\d{1,24}$/.test(v)) ? BigInt(v) : null);
  const out = (n) => (n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString());

  /** Codex token_count reports input including cached reads; every other shape goes to the kernel normaliser. */
  function normalize(u) {
    if (!u || typeof u !== 'object') return null;
    let raw = u;
    if (u.cached_input_tokens !== undefined && u.cache_read_input_tokens === undefined) {
      const total = count(u.input_tokens), read = count(u.cached_input_tokens), output = count(u.output_tokens);
      if (u.input_tokens === undefined || u.output_tokens === undefined || [total, read, output].includes(null) || read > total) return null;
      raw = { prompt_tokens: total.toString(), prompt_tokens_details: { cached_tokens: read.toString() }, completion_tokens: output.toString() };
    }
    const n = normalizeUsage(raw);
    if (!n.ok) return null;
    const write = n.cache_write + n.cache_write_5m + n.cache_write_1h;
    return { raw, n, write, total: n.input + n.cache_read + write, separate: n.convention === 'exclusive' };
  }
  const money = (v) => {
    if (v === undefined || v === null || v === '') return { value: null, invalid: false };
    const n = parseUsd30(v, false);
    return n === null ? { value: null, invalid: true } : { value: usd30(n), invalid: false, n };
  };

  /** @param {any} args @param {any} [card] */
  function reconcileReceipt(args, card = null) {
    const model = typeof args?.model === 'string' ? args.model.trim() : '';
    const u = normalize(args?.usage ?? args);
    const billed = money(args?.actual_billed_usd);
    let reason = !model ? 'MISSING_MODEL' : !u ? 'INVALID_USAGE' : !card?.doc ? 'UNKNOWN_RATE' : null;
    let expected = null, expected30 = null, evidence = [], single = [];
    if (!reason) {
      // Price at the receipt's time when the ledger covers it, otherwise at today's rate card.
      let p = args.at ? priceUsage(card.doc, u.raw, { channel: card.channel, at: args.at }) : null;
      if (!p?.ok) p = priceUsage(card.doc, u.raw, { channel: card.channel });
      if (!p.ok) reason = (p.issues || []).find((i) => /RATE|CHANNEL|TIER/.test(i)) || 'UNKNOWN_RATE';
      else if (p.tier_unverified) reason = 'TIER_UNVERIFIED';
      else { expected30 = p.expected30; expected = usd30(p.expected30); single = [...new Set(p.lines.filter((l) => l.status === 'SECONDARY_SINGLE').map((l) => l.dim))]; }
      evidence = [...new Set((card.doc.channels[card.channel]?.atoms || []).filter((a) => a.to == null).flatMap((a) => (a.ev || []).map((e) => e.src)))]
        .slice(0, 6).map((source) => ({ source, observed_at: card.verified_at }));
    }
    // A single secondary source can estimate, never reconcile (data commitment 'single-source-opt-in').
    const gated = single.length > 0 && !args?.allow_single_source && billed.n !== undefined;
    const status = reason || (billed.invalid ? 'INVALID_BILLED_AMOUNT' : billed.value === null ? 'ESTIMATE_ONLY' : gated ? 'UNVERIFIED_RATE' : 'RECONCILED');
    const delta = !gated && expected30 !== null && billed.n !== undefined ? billed.n - expected30 : null;
    const variance = delta === null ? null : usd30(delta);
    const variance_status = delta === null ? status : delta === 0n ? 'MATCH' : delta > 0n ? 'ABOVE_RATE_CARD' : 'BELOW_RATE_CARD';
    return {
      status, variance_status, model_id: model || null, channel: card?.channel ?? null,
      normalized_usage: u ? { uncached_input_tokens: out(u.n.input), cache_read_tokens: out(u.n.cache_read), cache_write_tokens: out(u.write),
        output_tokens: out(u.n.output), total_input_tokens: out(u.total), input_convention: u.separate ? 'exclusive' : 'inclusive' } : null,
      single_source_dims: single,
      rate_source: { status: card?.doc?.channels?.[card.channel]?.status ?? 'unknown', channel: card?.channel ?? null, verified_at: card?.verified_at ?? null, evidence,
        ledger_url: card ? `https://www.etuki.com/api/v1/ledger/model/${card.doc.id}` : null },
      exact_usd: { expected, billed: billed.value, variance, modeled_cache_savings: null, modeled_cache_cost: null },
    };
  }

  function sumUsd(values) {
    if (!values.length) return null;
    let sum = 0n;
    for (const v of values) { if (v === null || v === undefined) return null; const n = parseUsd30(v, true); if (n === null) return null; sum += n; }
    return usd30(sum);
  }

  return { CHANNEL: 'vendor', selectRateCard, reconcileReceipt, sumUsd };
}

/** Fetch every vendor's own rate cards. The request set is the same for every user and carries nothing about them. */
export async function fetchVendorRates({ fetchImpl = globalThis.fetch, base = LEDGER_VENDOR_BASE, vendors = null, timeoutMs = 8000 } = {}) {
  const get = async (url) => {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
      const r = await fetchImpl(url, { ...(ac ? { signal: ac.signal } : {}), headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { if (t) clearTimeout(t); }
  };
  const list = vendors || ((await get(base)).vendors || []);
  const parts = await Promise.all(list.map((v) => get(base + encodeURIComponent(v)).catch(() => null)));
  const models = parts.flatMap((p) => (Array.isArray(p?.models) ? p.models : []));
  const epochs = parts.map((p) => p?.data_epoch).filter((x) => typeof x === 'string').sort();
  return models.length ? { last_synced_utc: epochs[0] || null, fetched_at: new Date().toISOString(), source: base, vendors: list, models } : null;
}
