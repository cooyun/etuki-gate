#!/usr/bin/env node
// etuki-watchdog — watch a team usage log and push alerts to Slack, Feishu, DingTalk, Discord or any webhook.
// Runs on your machine with the same audit engine as https://www.etuki.com/audit/team (9 stages, team › key › endpoint).
// Only model names leave the machine (to fetch public vendor rate cards, cached 6 h). Prompts, keys and usage stay local.
//   npx -p etuki-finops-mcp etuki-watchdog --log usage.csv --webhook https://hooks.slack.com/... --format slack
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const LEDGER_DIR = [join(here, 'ledger'), join(here, '..', '..', 'lib', 'ledger')].find((d) => existsSync(join(d, 'audit.mjs')));
const { auditTeam, parseExport } = await import(pathToFileURL(join(LEDGER_DIR, 'audit.mjs')).href);

const BASE = (process.env.ETUKI_BASE || 'https://www.etuki.com').replace(/\/$/, '');
const CACHE = join(process.env.ETUKI_HOME || join(homedir(), '.etuki'), 'watchdog-models.json');
const TTL = 6 * 3600e3;

export function parseArgs(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1]; const e = argv.find((a) => a.startsWith(f + '=')); return e ? e.slice(f.length + 1) : d; };
  return { log: get('--log', ''), webhook: get('--webhook', ''), format: get('--format', 'json'), maxKeyHourUsd: get('--max-key-hour-usd', get('--max-account-hour-usd', '')),
    minCacheHitPct: Number(get('--min-cache-hit-pct', '0')), loopCalls: Number(get('--loop-calls-5m', '30')), intervalSec: Math.max(15, Number(get('--interval-sec', '60'))),
    windowMin: Math.max(5, Number(get('--window-min', '60'))), once: argv.includes('--once'), help: argv.includes('--help') || argv.includes('-h') };
}

/** Model documents from the public ledger, cached on disk. Unknown models stay unpriced (never $0). */
export function modelLoader({ fetchImpl = globalThis.fetch, cacheFile = CACHE, now = () => Date.now() } = {}) {
  let mem = null;
  const load = async () => { if (mem) return mem; try { mem = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { mem = {}; } return mem; };
  const save = async () => { try { await mkdir(dirname(cacheFile), { recursive: true }); await writeFile(cacheFile, JSON.stringify(mem)); } catch {} };
  return async (q) => {
    const m = await load(); const hit = m[q];
    if (hit && now() - hit.at < TTL) return hit.doc;
    try {
      const r = await fetchImpl(`${BASE}/api/v1/ledger/model/${String(q).split('/').map(encodeURIComponent).join('/')}`, { headers: { accept: 'application/json' } });
      const j = r.ok ? await r.json() : null;
      const doc = j?.model && (j.resolution?.confidence ?? 0) >= 0.9 ? j.model : null;
      m[q] = { at: now(), doc }; await save(); return doc;
    } catch { return hit?.doc ?? null; }
  };
}

export function formatAlerts(alerts, res, format) {
  const line = (a) => `${a.severity === 'CRITICAL' ? '\u{1F534}' : '\u{1F7E0}'} ${a.type} · ${[a.scope.team, a.scope.key, a.scope.endpoint].filter(Boolean).join(' › ')} · `
    + (a.value_usd ? `$${a.value_usd} > $${a.threshold_usd} in ${a.at}` : a.value_pct !== undefined ? `cache hit ${a.value_pct}% < ${a.threshold_pct}%` : `${a.value_calls_per_5m} calls / 5 min`);
  const head = `Etuki watchdog: ${alerts.length} alert${alerts.length === 1 ? '' : 's'} · recoverable $${res.summary?.recoverable_usd ?? '0'}${res.pinpoints?.[0] ? ` · top leak: ${res.headline}` : ''}`;
  const text = [head, ...alerts.slice(0, 20).map(line)].join('\n');
  if (format === 'slack') return { text };
  if (format === 'discord') return { content: text.slice(0, 1990) };
  if (format === 'feishu') return { msg_type: 'text', content: { text } };
  if (format === 'dingtalk') return { msgtype: 'text', text: { content: text } };
  return { alerts, summary: res.summary, headline: res.headline, pinpoints: (res.pinpoints || []).slice(0, 3) };
}

const alertKey = (a) => `${a.type}|${a.scope.team}|${a.scope.key}|${a.scope.endpoint ?? ''}|${a.at ?? ''}`;

/** One check: audit the last `windowMin` minutes of the log; return only alerts not seen before. */
export async function checkOnce(opts, { getDoc, seen = new Set(), now = Date.now() } = {}) {
  const rows = parseExport(await readFile(opts.log, 'utf8'));
  const since = now - opts.windowMin * 60e3;
  const recent = rows.filter((r) => { const t = Date.parse(String(r.timestamp ?? r.time ?? r.created_at ?? '')); return !Number.isFinite(t) || t >= since; });
  const res = await auditTeam(recent, getDoc, { max_key_hour_usd: opts.maxKeyHourUsd || undefined, min_cache_hit_pct: opts.minCacheHitPct || undefined, loop_calls_per_5m: opts.loopCalls });
  const fresh = (res.alerts || []).filter((a) => !seen.has(alertKey(a)));
  for (const a of fresh) seen.add(alertKey(a));
  return { res, fresh, rows: recent.length };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || !o.log) {
    process.stdout.write(`etuki-watchdog --log <usage.csv|jsonl> [options]
  --webhook <url>             Slack / Feishu / DingTalk / Discord / any HTTPS webhook (omit to print JSON)
  --format <type>             slack | feishu | dingtalk | discord | json (default json)
  --max-key-hour-usd <n>      alert when one API key spends more than n USD in a clock hour
  --min-cache-hit-pct <n>     alert when a key's cache-hit share on prompts >= 4096 tokens falls below n %
  --loop-calls-5m <n>         alert when one key+endpoint makes more than n calls in 5 minutes (default 30)
  --window-min <n>            minutes of log to audit each check (default 60)
  --interval-sec <n>          seconds between checks (default 60)
  --once                      one check; exit code 2 if a CRITICAL alert fires
`); process.exit(o.log ? 0 : 1);
  }
  const getDoc = modelLoader(), seen = new Set();
  const tick = async () => {
    const { res, fresh, rows } = await checkOnce(o, { getDoc, seen });
    const stamp = new Date().toISOString();
    if (!fresh.length) { process.stdout.write(`${stamp} ok · ${rows} rows · recoverable $${res.summary?.recoverable_usd ?? '0'}\n`); return false; }
    const body = formatAlerts(fresh, res, o.format);
    if (o.webhook) {
      const r = await fetch(o.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch((e) => ({ ok: false, status: e.message }));
      process.stdout.write(`${stamp} ${fresh.length} alert(s) → webhook ${r.ok ? 'sent' : `FAILED (${r.status})`}\n`);
    } else process.stdout.write(JSON.stringify(body, null, 2) + '\n');
    return fresh.some((a) => a.severity === 'CRITICAL');
  };
  if (o.once) process.exit((await tick()) ? 2 : 0);
  for (;;) { try { await tick(); } catch (e) { process.stdout.write(`${new Date().toISOString()} check failed: ${e.message}\n`); } await new Promise((r) => setTimeout(r, o.intervalSec * 1000)); }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
