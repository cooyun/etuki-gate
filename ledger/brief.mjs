// Daily brief selection: newest + most-used + biggest price moves, weighted by evidence grade.
// Inputs are documents the collector already built; nothing is invented when nothing changed.
import { LEDGER_GRADE } from './consolidate.mjs';
import { priceUsage } from './kernel.mjs';
import { usd30, toCount } from './decimal.mjs';

const GRADE_W = { VERIFIED: 1, AUTHORITATIVE_SINGLE: 0.8, CORROBORATED_SECONDARY: 0.3 };
// A change is reported only when the new price has publishable evidence and is not a time-of-day rate flip.
const PUBLISHABLE = new Set(['VERIFIED', 'AUTHORITATIVE_SINGLE', 'CORROBORATED_SECONDARY']);
const jump = (c) => { const a = Number(c.old), b = Number(c.new); return a > 0 && b > 0 ? Math.max(a / b, b / a) : 1; };
export const reportableChange = (c) => PUBLISHABLE.has(c.status) && !c.time_of_day
  && !String(c.channel || '').startsWith('router:')
  && (jump(c) < 2 || c.status === 'VERIFIED');

function moveSize(change) {
  if (!change.old || !change.new) return 0.5;
  const a = Number(change.old), b = Number(change.new);
  return a > 0 && Number.isFinite(b) ? Math.min(1, Math.abs(b - a) / a) : 0;
}

/** A fixed coding-session workload priced on the ledger (10 turns, growing context, warm cache). */
export function sessionWorkload() {
  return { turns: 10, prefix_tokens: 20000n, growth_per_turn: 3000n, output_per_turn: 800n };
}
export function priceSession(doc, now) {
  const w = sessionWorkload();
  let total = 0n; let first = true;
  for (let t = 0; t < w.turns; t++) {
    const history = w.growth_per_turn * BigInt(t);
    const usage = first
      ? { input: history, cache_read: 0n, cache_write: 0n, cache_write_5m: w.prefix_tokens, cache_write_1h: 0n, output: w.output_per_turn, storage_token_hours: 0n }
      : { input: w.growth_per_turn, cache_read: w.prefix_tokens + history - w.growth_per_turn, cache_write: 0n, cache_write_5m: 0n, cache_write_1h: 0n, output: w.output_per_turn, storage_token_hours: 0n };
    const p = priceUsage(doc, { ...usage, ok: true, notes: [], reasoning_tokens: 0n }, { now });
    if (!p.ok || p.tier_unverified) return null;
    total += p.expected30; first = false;
  }
  return usd30(total);
}

/**
 * models: {id: doc}; index: entries; changes: recent change records; radar: radar rows; date: YYYY-MM-DD.
 */
export function buildBrief({ models, index, changes, radar, date, now }) {
  const nowMs = Date.parse(now);
  const week = nowMs - 7 * 86400e3;
  const popMax = Math.max(1, ...index.map((e) => e.pop || 0));
  // Models already listed at the ledger's first collection are dated by their release date, not by our first sighting.
  let genesis = Infinity; for (const e of index) { const t = Date.parse(e.fs || ''); if (t < genesis) genesis = t; }
  const seenAt = (e) => { const t = Date.parse(e.fs || now); if (Number.isFinite(genesis) && t - genesis < 6 * 3600e3) { const r = Date.parse(`${e.rel || ''}T00:00:00Z`); return Number.isFinite(r) ? r : 0; } return t; };
  const recentChanges = changes.filter((c) => Date.parse(c.at) >= week && reportableChange(c));
  const changedIds = new Set(recentChanges.map((c) => c.model));
  const newIds = new Set(radar.filter((r) => Date.parse(r.first_seen_at) >= week).map((r) => r.id));
  const top = [...index].sort((a, b) => (b.pop || 0) - (a.pop || 0)).slice(0, 50).map((e) => e.id);
  const pool = new Set([...changedIds, ...newIds, ...top]);
  const scored = [];
  for (const id of pool) {
    const doc = models[id]; const e = index.find((x) => x.id === id); if (!doc || !e) continue;
    const fs = seenAt(e); const ageDays = Math.max(0, (nowMs - fs) / 86400e3);
    const fresh = Math.exp(-ageDays / 3);
    const pop = (e.pop || 0) / popMax;
    const move = Math.max(0, ...recentChanges.filter((c) => c.model === id).map(moveSize));
    const grade = GRADE_W[e.st] ?? 0;
    scored.push({ id, score: 0.35 * fresh + 0.3 * pop + 0.2 * move + 0.15 * grade, fresh, pop, move, grade, e });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const perVendor = new Map(); const headlines = [];
  for (const s of scored) {
    if (!LEDGER_GRADE.has(s.e.st)) continue;
    const n = perVendor.get(s.e.vendor) || 0; if (n >= 2) continue;
    perVendor.set(s.e.vendor, n + 1);
    const doc = models[s.id];
    const ch = doc.channels?.[s.e.ch];
    const ev = (ch?.atoms || []).find((a) => a.to == null && a.dim === 'input')?.ev?.[0] || null;
    headlines.push({ id: s.id, name: s.e.name, vendor: s.e.vendor, why: [s.fresh > 0.5 ? 'NEW' : null, s.move > 0 ? 'PRICE_MOVE' : null, s.pop > 0.6 ? 'WIDELY_LISTED' : null].filter(Boolean),
      input_usd_per_1m: s.e.h?.input ?? null, output_usd_per_1m: s.e.h?.output ?? null, cache_read_usd_per_1m: s.e.h?.cache_read ?? null,
      context_window: s.e.ctx, tiered: s.e.tiered, status: s.e.st, session_10_turn_usd: priceSession(doc, nowMs),
      source_url: ev?.url ?? null, retrieved_at: ev?.at ?? null });
    if (headlines.length >= 3) break;
  }
  const newModels = radar.filter((r) => Date.parse(r.first_seen_at) >= week).slice(0, 15).map((r) => {
    const e = index.find((x) => x.id === r.id);
    return { ...r, input_usd_per_1m: e?.h?.input ?? null, output_usd_per_1m: e?.h?.output ?? null, tiered: !!e?.tiered };
  });
  const priceMoves = recentChanges.filter((c) => c.old && c.new).slice(0, 25);
  const cacheMoves = recentChanges.filter((c) => c.dim === 'cache_read' || c.dim === 'cache_write' || c.dim === 'cache_storage_hour').slice(0, 15);
  const sessionTable = scored.filter((s) => LEDGER_GRADE.has(s.e.st)).slice(0, 12).map((s) => ({ id: s.id, name: s.e.name, session_10_turn_usd: priceSession(models[s.id], nowMs) }))
    .filter((r) => r.session_10_turn_usd !== null).sort((a, b) => Number(a.session_10_turn_usd) - Number(b.session_10_turn_usd));
  const quiet = !headlines.length && !newModels.length && !priceMoves.length;
  return { date, generated_at: now, quiet, quiet_note: quiet ? 'No verified price movements or new vendor listings in the last 7 days.' : null,
    headlines, new_models: newModels, price_moves: priceMoves, cache_moves: cacheMoves, session_workload: { description: '10-turn coding session: 20k-token cached prefix written once (5-minute TTL), +3k tokens history per turn, 800 output tokens per turn', table: sessionTable },
    method: { weights: { freshness: 0.35, popularity: 0.3, price_move: 0.2, evidence_grade: 0.15 }, headline_rule: 'ledger-grade evidence only, at most two per vendor' } };
}
