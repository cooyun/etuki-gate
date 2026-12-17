// Flatten signed ledger documents into a tidy, reusable dataset (one row per current price atom).
// Pure: no I/O. Used by scripts/export-dataset.mjs (Hugging Face / Kaggle upload) and its tests.

export const DATASET_COLUMNS = [
  'model_id', 'vendor', 'model_name', 'channel', 'channel_status', 'dimension', 'usd_per_1m_tokens',
  'tier_prompt_tokens_gt', 'tier_prompt_tokens_lte', 'batch', 'region', 'cache_ttl', 'service_tier',
  'evidence_status', 'vendor_published', 'valid_from', 'promo_valid_until', 'sources', 'source_urls', 'captured_at',
  'context_window', 'max_output_tokens',
];

const VENDOR_GRADE = new Set(['VERIFIED', 'AUTHORITATIVE_SINGLE']);
const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Current (to == null) price atoms of every document, sorted for stable diffs. Unknown stays empty, never 0. */
export function datasetRows(docs) {
  const rows = [];
  for (const d of docs || []) {
    for (const [channel, ch] of Object.entries(d?.channels || {})) {
      for (const a of ch?.atoms || []) {
        if (a.to != null || a.usd === null || a.usd === undefined || a.dim === 'geo_multiplier') continue;
        const ev = Array.isArray(a.ev) ? a.ev.filter((e) => !e.disagrees) : [];
        const captured = ev.map((e) => e.at).filter(Boolean).sort().pop() || null;
        rows.push({
          model_id: d.id, vendor: d.vendor ?? null, model_name: d.name ?? null, channel, channel_status: ch.status ?? null,
          dimension: a.dim, usd_per_1m_tokens: String(a.usd),
          tier_prompt_tokens_gt: a.tier?.gt ?? null, tier_prompt_tokens_lte: a.tier?.lte ?? null,
          batch: !!a.mod?.batch, region: a.mod?.geo || 'global', cache_ttl: a.mod?.ttl ?? null, service_tier: a.mod?.svc || 'standard',
          evidence_status: a.status ?? null, vendor_published: VENDOR_GRADE.has(a.status),
          valid_from: a.from ?? null, promo_valid_until: a.valid_until ?? null,
          sources: [...new Set(ev.map((e) => e.src).filter(Boolean))].join('|'),
          source_urls: [...new Set(ev.map((e) => e.url).filter(Boolean))].join('|'),
          captured_at: captured, context_window: d.context_window ?? null, max_output_tokens: d.max_output ?? null,
        });
      }
    }
  }
  const key = (r) => [r.model_id, r.channel, r.dimension, r.service_tier, r.batch, r.region, r.cache_ttl ?? '', r.tier_prompt_tokens_gt ?? '', r.tier_prompt_tokens_lte ?? ''].join('\u0000');
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export function toCsv(rows) {
  return [DATASET_COLUMNS.join(','), ...rows.map((r) => DATASET_COLUMNS.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';
}

export function datasetSummary(rows, manifest) {
  const models = new Set(rows.map((r) => r.model_id));
  const vendorModels = new Set(rows.filter((r) => r.vendor_published).map((r) => r.model_id));
  return {
    data_epoch: manifest?.epoch ?? null, merkle_root: manifest?.root ?? null, signature_alg: manifest?.alg ?? null, key_id: manifest?.key_id ?? null,
    rows: rows.length, models: models.size, models_with_vendor_published_prices: vendorModels.size,
    vendors: new Set(rows.map((r) => r.vendor).filter(Boolean)).size,
  };
}

/** Hugging Face dataset card (README.md with YAML front matter). Numbers come from the export itself. */
export function datasetCard(summary, { site = 'https://www.etuki.com' } = {}) {
  return `---
license: cc-by-4.0
pretty_name: Etuki LLM API price ledger
language: [en]
tags: [llm, pricing, finops, tokens, prompt-caching]
size_categories: [10K<n<100K]
configs:
  - config_name: default
    data_files: prices.csv
---

# Etuki LLM API price ledger

Token prices for ${summary.models} model IDs from ${summary.vendors} vendors, one row per current price
(input, output, cache read/write, batch, regions, service tiers, long-context tiers). ${summary.models_with_vendor_published_prices}
models have prices taken from the vendor's own pricing page (\`vendor_published = true\`); the rest come from public
datasets and routers and are labelled with their evidence status.

- Data epoch: ${summary.data_epoch}
- Rows: ${summary.rows}
- Merkle root: \`${summary.merkle_root}\` (${summary.signature_alg || 'unsigned'}${summary.key_id ? `, key ${summary.key_id}` : ''})

## Columns

| column | meaning |
|---|---|
| usd_per_1m_tokens | Exact decimal USD per 1M tokens, as a string. Unknown prices are absent, never 0. |
| dimension | input, output, cache_read, cache_write, cache_storage_hour, ... |
| tier_prompt_tokens_gt / _lte | Long-context price tier boundaries (prompt tokens). |
| evidence_status | VERIFIED, AUTHORITATIVE_SINGLE (vendor page), CORROBORATED_SECONDARY, SECONDARY_SINGLE, ... |
| captured_at | When the source page was fetched (not the vendor's effective date). |
| promo_valid_until | End of a promotional price published by the vendor. |
| sources / source_urls | Every source that reported this value, pipe-separated. |

## Verify

\`manifest.json\` is the signed ledger manifest. Each model document hashes to a Merkle leaf; the root is signed with
Ed25519. Recompute it with the open-source verifier: \`npx -y etuki-finops-mcp --verify\`, or fetch
${site}/api/v1/ledger/pack and ${site}/api/v1/ledger/pack/leaves/0.

## Source and updates

Collected every 6 hours by the Etuki ledger (${site}/methodology) and exported weekly. Live API: ${site}/api/v1/ledger.
Please credit "Etuki LLM price ledger (${site})" with a link.
`;
}
