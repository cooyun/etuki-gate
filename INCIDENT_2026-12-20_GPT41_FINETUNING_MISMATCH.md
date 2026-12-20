# Incident: Fine-tuning table priced as base chat rate (openai/gpt-4-1)

**Date found:** 2026-12-20 · **Status:** Fixed, tested, pending deploy · **Severity:** Medium (one
vendor channel on one legacy model; caught before it produced a false "above rate card" verdict)

## What happened

While looking for a price correction to submit upstream to LiteLLM, we instead found a discrepancy
in our own data: the ledger's `vendor:openai` channel for `openai/gpt-4-1` showed input/output/cache
rates of $3.00 / $12.00 / $0.75 per 1M tokens, while every independent cross-check we carry
(LiteLLM, models.dev, two Helicone datasets, OpenRouter) agreed on $2.00 / $8.00 / $0.50 — and
multiple other third-party trackers, checked independently, confirmed $2.00 / $8.00 is correct.

**The system did not silently present this as trustworthy.** The `vendor:openai` channel was
already flagged `CONFLICT`, with every disagreeing source marked `disagrees: true` on each atom.
The model's overall `VERIFIED` status came entirely from a different channel (`router:openrouter`,
confirmed by three independent sources) — so no user-facing verdict was actually wrong. But our own
first-party scrape of OpenAI's page was.

## Root cause

OpenAI's pricing page lists `gpt-4.1-2025-04-14` as **Deprecated** and no longer in the current
flagship chat-completion table — but it still appears in the page's separate **Fine-tuning**
section, priced there at $3.00 / $12.00 (fine-tuned inference legitimately costs more than base
inference). Our table scraper (`parseVendorPricingHtml` in `lib/ledger/sources.mjs`) extracted
every `<table>` on the page without checking which product section it belonged to, so the
Fine-tuning table's price silently became "the" vendor:openai chat price for a model whose real
current chat-completion entry no longer exists on the page.

## Fix

Added a check: a table whose nearest heading(s) match `/fine-?tun(e|ing)/i` is skipped entirely
rather than folded into the base vendor chat channel. A model that now exists ONLY in a Fine-tuning
table (no current flagship row) is correctly priced as "not found this run," which feeds the
ledger's existing `carried_forward: NOT_LISTED_THIS_RUN` path — the right outcome, since the model
being carried verbatim from the Fine-tuning table would have been just as wrong.

Verified against a real, browser-saved copy of the live OpenAI pricing page: the fix removes
exactly the two polluted records (`gpt-4-1`, `gpt-4-1-mini`) and leaves every current flagship
model's extraction untouched (spot-checked `gpt-6.2-sol`, 25 price dimensions, unaffected).

Regression coverage added: `tests/ledger-fixes-1220.test.mjs` (two cases — a Fine-tuning table never
overwrites a model's base price when both exist on the page; a model with ONLY a Fine-tuning entry
gets no price from that page at all).

## Why we're publishing this

Anyone can claim their data is "signed" and "verified." The useful test is what happens when the
data is wrong anyway: this is public, dated, and traceable to a specific commit — not folded
quietly into a changelog line. The channel-conflict detection that caught the mismatch in the first
place is the same mechanism public users see at `/api/v1/ledger/discrepancies` and on `/data`.
