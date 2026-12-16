#!/usr/bin/env node
// etuki-monitor — continuous, read-only AI spend monitoring that never sends your usage to Etuki.
// Pulls usage from the provider's own reporting API (or a LiteLLM proxy / log file), audits it locally with the same
// engine as /audit/team, and posts a daily leak report plus real-time alerts to Slack, Feishu, DingTalk, Discord or Teams.
//
//   npx -p etuki-finops-mcp etuki-monitor --source anthropic --days 1 --webhook $SLACK_WEBHOOK --format slack
//   npx -p etuki-finops-mcp etuki-monitor --source openai,anthropic --every 1h --report-at 09:00
//
// Keys come from the environment only: ANTHROPIC_ADMIN_KEY, OPENAI_ADMIN_KEY, LITELLM_URL / LITELLM_KEY.
// Only model names are sent to www.etuki.com (to fetch public rate cards, cached 6 h).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const LEDGER_DIR = [join(here, 'ledger'), join(here, '..', '..', 'lib', 'ledger')].find((d) => existsSync(join(d, 'audit.mjs')));
const imp = (f) => import(pathToFileURL(join(LEDGER_DIR, f)).href);
const { auditTeam } = await imp('audit.mjs');
const { pull } = await imp('connectors.mjs');
const { dailyReport, formatFor } = await imp('daily-report.mjs');
const { modelLoader } = await import(pathToFileURL(join(here, 'watchdog.mjs')).href);

const HOME = process.env.ETUKI_HOME || join(homedir(), '.etuki');
const STATE = join(HOME, 'monitor-state.json');

export function parseArgs(argv) {
  const get = (f, d) => { const i = argv.indexOf(f); if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1]; const e = argv.find((a) => a.startsWith(f + '=')); return e ? e.slice(f.length + 1) : d; };
  const every = get('--every', ''); const m = /^(\d+)\s*(m|h)$/.exec(every);
  return { sources: get('--source', 'file').split(',').map((s) => s.trim()).filter(Boolean), file: get('--file', ''), days: Number(get('--days', '1')),
    webhook: get('--webhook', process.env.ETUKI_WEBHOOK || ''), format: get('--format', process.env.ETUKI_WEBHOOK_FORMAT || 'json'),
    everyMs: m ? Number(m[1]) * (m[2] === 'h' ? 3600e3 : 60e3) : 0, reportAt: get('--report-at', ''), maxKeyHourUsd: get('--max-key-hour-usd', ''),
    minCacheHitPct: Number(get('--min-cache-hit-pct', '0')), failOverUsd: get('--fail-over-usd', ''), out: get('--out', ''), title: get('--title', ''),
    help: argv.includes('--help') || argv.includes('-h') };
}

export async function runOnce(o, { fetchImpl = fetch, getDoc = modelLoader(), now = Date.now() } = {}) {
  const rows = [], cost = [], notes = [];
  for (const s of o.sources) {
    const r = await pull(s, { key: s === 'anthropic' ? process.env.ANTHROPIC_ADMIN_KEY : s === 'openai' ? process.env.OPENAI_ADMIN_KEY : process.env.LITELLM_KEY,
      url: process.env.LITELLM_URL, path: o.file, days: o.days, fetchImpl, now });
    rows.push(...r.rows); cost.push(...r.cost_rows); notes.push(...r.notes);
  }
  const res = await auditTeam(rows, getDoc, { max_key_hour_usd: o.maxKeyHourUsd || undefined, min_cache_hit_pct: o.minCacheHitPct || undefined });
  const billed = cost.length ? String(cost.reduce((s, c) => s + Number(c.billed_usd || 0), 0)) : undefined;
  let state = {}; try { state = JSON.parse(await readFile(STATE, 'utf8')); } catch {}
  const rep = dailyReport(res, { state, billedUsd: billed, title: o.title || undefined, period: `last ${o.days * 24} h` });
  await mkdir(HOME, { recursive: true }).catch(() => {}); await writeFile(STATE, JSON.stringify(rep.state)).catch(() => {});
  return { res, rep, notes, billed };
}

async function post(o, rep) {
  if (!o.webhook) { process.stdout.write(rep.text + '\n'); return; }
  const r = await fetch(o.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(formatFor(o.format, rep)) }).catch((e) => ({ ok: false, status: e.message }));
  process.stdout.write(`${new Date().toISOString()} report → webhook ${r.ok ? 'sent' : `FAILED (${r.status})`}\n`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(`etuki-monitor [options]
  --source <list>        anthropic, openai, litellm, file (comma separated; default file)
  --file <path>          usage export for --source file (CSV / JSONL / JSON)
  --days <n>             look-back window (default 1)
  --webhook <url>        Slack / Feishu / DingTalk / Discord / Teams webhook (or ETUKI_WEBHOOK)
  --format <type>        slack | feishu | dingtalk | discord | teams | json
  --every <n>m|<n>h      keep running and check every interval (alerts are sent when they fire)
  --report-at HH:MM      with --every: send the daily report once a day at this local time
  --max-key-hour-usd <n> alert when one API key spends more than n USD in a clock hour
  --min-cache-hit-pct <n> alert when a key's cache-hit share falls below n %
  --fail-over-usd <n>    exit code 2 when recoverable spend exceeds n (for CI)
  --out <file>           also write the full audit JSON
Keys: ANTHROPIC_ADMIN_KEY, OPENAI_ADMIN_KEY, LITELLM_URL, LITELLM_KEY. They are sent only to the provider.
`); return;
  }
  const once = async () => {
    const { res, rep, notes } = await runOnce(o);
    for (const n of notes) process.stderr.write(n + '\n');
    if (o.out) await writeFile(o.out, JSON.stringify(res, null, 1));
    return { res, rep };
  };
  if (!o.everyMs) {
    const { rep } = await once(); await post(o, rep);
    if (o.failOverUsd && Number(rep.summary.recoverable_usd) > Number(o.failOverUsd)) process.exit(2);
    return;
  }
  let lastReport = '';
  for (;;) {
    try {
      const { res, rep } = await once();
      const today = new Date().toISOString().slice(0, 10), hhmm = new Date().toTimeString().slice(0, 5);
      if ((res.alerts || []).some((a) => a.severity === 'CRITICAL')) await post(o, { ...rep, text: `🔴 ${rep.text}` });
      else if (o.reportAt && hhmm >= o.reportAt && lastReport !== today) { await post(o, rep); lastReport = today; }
    } catch (e) { process.stderr.write(`${new Date().toISOString()} check failed: ${e.message}\n`); }
    await new Promise((r) => setTimeout(r, o.everyMs));
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch((e) => { process.stderr.write(`etuki-monitor: ${e.message}\n`); process.exit(1); });
