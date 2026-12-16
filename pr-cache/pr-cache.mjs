// Prompt-cache impact of a pull request. Reads the matching files at the base and head commits, treats their
// concatenation (in path order) as the cached prefix, and prices the difference on the vendor's own rate card.
// Nothing but the model name leaves the runner.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const env = process.env;
const globs = String(env.INPUT_GLOBS || '').split(',').map((s) => s.trim()).filter(Boolean);
const git = (c) => execSync(`git ${c}`, { encoding: 'utf8', maxBuffer: 64 << 20 });
const toRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
const res = globs.map(toRe);
const files = (sha) => git(`ls-tree -r --name-only ${sha}`).split('\n').filter((f) => f && res.some((r) => r.test(f))).sort();
const read = (sha, f) => { try { return git(`show ${sha}:${JSON.stringify(f).slice(1, -1)}`); } catch { return ''; } };
const tokens = (s) => Math.ceil(Buffer.byteLength(s, 'utf8') / 4); // planning estimate; exact counts come from the provider
const prefix = (sha) => files(sha).map((f) => `--- ${f}\n${read(sha, f)}`).join('\n');
const base = prefix(env.BASE_SHA), head = prefix(env.HEAD_SHA);
const h = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// Where the first byte changes: everything after it can no longer be read from cache on the first request.
let i = 0; while (i < base.length && i < head.length && base[i] === head[i]) i++;
const changedAt = base === head ? null : i;
const volatile = /\b(20\d\d-\d\d-\d\d|\d{10,13}|uuid|Date\.now|new Date\(|\{\{\s*(now|date|time|user|request_id)\s*\}\})/i;
const headVolatile = volatile.test(head) && !volatile.test(base);

const r = await fetch(`https://www.etuki.com/api/v1/ledger/model/${encodeURIComponent(env.INPUT_MODEL)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
const doc = r?.model; const ch = doc && (doc.channels?.[`vendor:${doc.vendor}`] || Object.values(doc.channels || {})[0]);
const rate = (dim) => { const a = (ch?.atoms || []).find((x) => x.to == null && x.dim === dim && !x.tier && !x.mod?.batch); return a ? Number(a.usd) : null; };
const inp = rate('input'), cr = rate('cache_read');
const req = Number(env.INPUT_REQUESTS || 0);
const tb = tokens(base), th = tokens(head);
let monthly = null, note = '';
if (inp !== null && cr !== null) {
  // Head prefix grows/shrinks: extra cached tokens cost cache-read; a volatile value makes the whole prefix full-price.
  const perReqBase = (tb * cr) / 1e6, perReqHead = headVolatile ? (th * inp) / 1e6 : (th * cr) / 1e6;
  monthly = (perReqHead - perReqBase) * req;
  note = headVolatile ? 'The head version adds a value that changes per request (date, id, template variable): the prefix will never be read from cache.' : 'Prefix size change priced at the cache-read rate.';
} else note = 'Model not priced in the ledger: cost impact not computed.';
const fail = monthly !== null && monthly > Number(env.INPUT_FAIL || Infinity);
const money = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : '−'}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const body = [`### Etuki prompt-cache check`, '',
  `| | Base | Head |`, `|---|---|---|`, `| Prompt files | ${files(env.BASE_SHA).length} | ${files(env.HEAD_SHA).length} |`, `| Prefix tokens (est.) | ${tb.toLocaleString()} | ${th.toLocaleString()} |`, `| Prefix hash | \`${h(base)}\` | \`${h(head)}\` |`, '',
  `**Monthly cost change at ${req.toLocaleString()} requests on ${doc?.name || env.INPUT_MODEL}: ${money(monthly)}**${fail ? ` — above the ${money(Number(env.INPUT_FAIL))} limit` : ''}`,
  '', note, changedAt !== null ? `First changed byte at offset ${changedAt}: every cached token after it is rewritten once after deploy.` : 'Prefix unchanged.',
  '', `<sub>Rates: ${inp === null ? 'n/a' : `$${inp} input / $${cr} cache read per 1M`} from the [Etuki ledger](https://www.etuki.com/models/${doc?.id || ''}). Token counts are estimates (bytes/4).</sub>`].join('\n');
console.log(body);
if (env.GH_TOKEN && env.PR) {
  await fetch(`https://api.github.com/repos/${env.REPO}/issues/${env.PR}/comments`, { method: 'POST', headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: JSON.stringify({ body }) }).catch(() => {});
}
if (fail) process.exit(2);
