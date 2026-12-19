# Etuki Open Specs (draft v0.1.0, 2026-12-19)

Two small, vendor-neutral formats this project already runs in production. Published here
so anyone can implement an independent reader or an independent prober against the same
rules, and reference the same vocabulary when they publish their own numbers.

This is a draft for comment, not a stability promise yet. Anything here can still change
before v1.0.0 -- open an issue if you build against it.

---

## 1. Price Atom format

A Price Atom is the smallest priced fact the ledger stores: one price dimension, for one
model, on one channel, as of one point in time, with the evidence that backs it.

```json
{
  "dim": "input",
  "usd": "2.000000000000",
  "tier": null,
  "mod": { "batch": false, "geo": "global", "ttl": null, "svc": "standard" }
}
```

- `dim` -- which price dimension: `input`, `output`, `cache_read`, `cache_write`,
  `batch_input`, `batch_output`, or a tier-qualified variant.
- `usd` -- decimal string (never a float) in USD per 1,000,000 tokens, at 12-digit scale.
  Exact, so two atoms can be compared without rounding error.
- `tier` -- the context-window tier this rate applies to (e.g. `">200000"`), or `null` for a
  flat rate.
- `mod` -- modifiers that change which rate applies: `batch` (bool), `geo` (string, default
  `"global"`), `ttl` (cache TTL in seconds, or `null`), `svc` (service tier, default
  `"standard"`).

### Provenance status

Every atom is published with a status from a fixed, ranked vocabulary (lower rank = stronger
evidence):

| status | rank | meaning |
|---|---|---|
| `VERIFIED` | 0 | vendor-published rate, corroborated by an independent aggregator |
| `AUTHORITATIVE_SINGLE` | 1 | vendor-published rate, no corroboration needed or available yet |
| `CORROBORATED_SECONDARY` | 2 | no vendor page; 2+ independent secondary sources agree |
| `SECONDARY_SINGLE` | 3 | exactly one secondary source; never used to settle a billing dispute |
| `NEEDS_REVIEW` | 7 | sources disagree in a way that needs a human to resolve |
| `CONFLICT` | 8 | sources disagree and the atom is withheld pending resolution |
| `REJECTED` | 9 | a candidate value failed a quality check and was dropped |

Rule: **an unknown price is `null`, never `$0`.** A rate with no evidence at all is absent
from the ledger rather than defaulted to zero or to another model's rate.

Every atom also carries `ev` (evidence): one entry per source, each with `src`, `url`,
`at` (ISO retrieval time) and `sha` (sha256 of the fetched bytes), so the atom's status is
independently re-derivable from the same evidence.

### Reference implementation

`lib/ledger/decimal.mjs` (the scaled-decimal arithmetic), `lib/ledger/consolidate.mjs` (the
status-assignment rules above, `STATUS_RANK` / `LEDGER_GRADE`), `lib/ledger/sign.mjs`
(Ed25519 signing + Merkle proof over a batch of atoms). Read `GET /api/v1/ledger/model/{id}`
on any channel for a live example.

---

## 2. Channel Probe Protocol

A channel probe is a tiny, real request sent to a router, reseller or gateway endpoint to
check two things a price list cannot tell you: **is this really the model family it claims to
be**, and **does it actually pass prompt-cache discounts through**. Every probe run is signed
and timestamped so the history itself is evidence.

### Tokenizer-family verdicts

| verdict | meaning |
|---|---|
| `MATCH` | token count matches the vendor's own count (or free counting endpoint) within tolerance |
| `TOKENIZER_MISMATCH` | reference came from the **vendor's own** API or official counting endpoint; this is not the model family it claims to be |
| `DIFFERS_FROM_PUBLIC_TOKENIZER` | reference came from a public tokenizer or "channel majority" vote; a weak signal only -- never write this up as "model swapped" |

### Cache pass-through verdicts

| verdict | meaning |
|---|---|
| `CACHE_HIT` | vendor-reported cache read discount appears on this channel |
| `NOT_PASSED_THROUGH` | vendor's own channel hits the cache; this channel reports 0 cache tokens on an identical request |
| `NOT_REPORTED` | the channel does not expose cache token counts at all |
| `CACHE_MISS` | no cache hit on this attempt (prefix not yet warm, or TTL expired) |
| `CACHE_FAILED` | the probe request itself errored |

### Rules a conforming prober follows

1. Smallest possible request; low frequency; never bypass a channel's stated rate limit;
   skip any channel whose terms explicitly forbid automated probing.
2. No API key or token is ever stored or published alongside a result -- only the verdict,
   timing and a signed record of the request/response shape.
3. A grade (`A`/`B`/`C`/`F`) is computed only from a **signed history**, never a single run:
   match rate, cache pass-through rate and median latency over a rolling window.
4. `group` is used only when the same channel is reachable under different names/accounts;
   never merge channels from different vendors into one group.
5. Without a vendor/official channel reference, the strongest claim a result can make is
   "differs from N of M channels" -- not "this is channel X pretending to be channel Y".

### Reference implementation

`lib/probes.mjs` (judgement rules, full comment block at the top of the file),
`ops/probes/targets.default.json` (target config shape), `scripts/channel-probes.mjs`
(runner + signing). Read `GET /api/v1/probes` or `GET /api/v1/probes/badge?channel=...&model=...`
for live signed results.

---

## Why this is published separately from the scraper

The code that turns these specs into a live ledger (which vendor pages to poll, how to parse
each one, rate-limit and retry policy per source) stays in the private collector. The format
and the judgement rules above are meant to be copied, extended and implemented independently
-- that is the point of writing them down as a spec instead of leaving them as comments in
application code. If you implement either of these, open an issue; corrections are welcome
and will bump the version at the top of this file.
