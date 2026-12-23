// Source adapters: vendor pricing pages and model-list APIs first, public datasets and routers as auxiliaries.
// Each adapter returns an Observation { source, kind, url, retrieved_at, sha256, extract_sha256, ok, error, records[] }.
// Only source locations live here (configuration). Every model, price, tier and date comes from the fetched bytes.
import { canonicalId, isCompoundLabel, canonicalVendor, classifyChannel, modelSlug, vendorFromModelName, idModifiers } from './resolve.mjs';
import { toScaled, fromScaled, RATE_SCALE } from './decimal.mjs';
import { sha256Hex, stableStringify } from './hash-utils.mjs';

export const VENDOR_PAGES = [
  { vendor: 'anthropic', kind: 'pricing', url: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  { vendor: 'anthropic', kind: 'min_cacheable', url: 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching' },
  { vendor: 'openai', kind: 'pricing', url: 'https://developers.openai.com/api/docs/pricing?lang=en' },
  { vendor: 'google', kind: 'pricing', url: 'https://aistudio.google.com/docs/pricing.md' },
  { vendor: 'deepseek', kind: 'pricing', url: 'https://api-docs.deepseek.com/quick_start/pricing' },
  // Mistral's pricing page is rendered client-side; its docs publish one Markdown page per model with a USD price table.
  { vendor: 'mistral', kind: 'pricing', url: 'https://docs.mistral.ai/llms/models/llms.txt', crawl: 'llms_index' },
  { vendor: 'xai', kind: 'pricing', url: 'https://docs.x.ai/docs/models.md' },
  // Kimi's pricing page is rendered client-side; its llms.txt lists each model with Input / Output / Cache Write / Cache Hit per MTok.
  { vendor: 'moonshot', kind: 'pricing', url: 'https://platform.moonshot.ai/llms.txt', format: 'card_list' },
  { vendor: 'zhipu', kind: 'pricing', url: 'https://docs.z.ai/guides/overview/pricing' },
  { vendor: 'cohere', kind: 'pricing', url: 'https://cohere.com/pricing' },
  // Alibaba Cloud Model Studio (Qwen). help.aliyun.com's own page quotes CNY only; this international docs
  // mirror is the USD-denominated one ($ per million tokens, same table shape the generic parser already reads).
  { vendor: 'alibaba', kind: 'pricing', url: 'https://docs.modelstudio.console.alibabacloud.com/en/model-studio/billing-for-model-studio' },
];
// Vendor model lists: discovery only (ids, created dates, context). Keys stay on the collector host.
export const VENDOR_MODEL_APIS = [
  { vendor: 'openai', url: 'https://api.openai.com/v1/models', auth: 'bearer', env: 'DISCOVERY_KEY_OPENAI' },
  { vendor: 'anthropic', url: 'https://api.anthropic.com/v1/models?limit=1000', auth: 'anthropic', env: 'DISCOVERY_KEY_ANTHROPIC' },
  { vendor: 'google', url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', auth: 'query', env: 'DISCOVERY_KEY_GEMINI' },
  { vendor: 'deepseek', url: 'https://api.deepseek.com/models', auth: 'bearer', env: 'DISCOVERY_KEY_DEEPSEEK' },
  { vendor: 'mistral', url: 'https://api.mistral.ai/v1/models', auth: 'bearer', env: 'DISCOVERY_KEY_MISTRAL' },
  { vendor: 'xai', url: 'https://api.x.ai/v1/models', auth: 'bearer', env: 'DISCOVERY_KEY_XAI' },
  { vendor: 'moonshot', url: 'https://api.moonshot.ai/v1/models', auth: 'bearer', env: 'DISCOVERY_KEY_MOONSHOT' },
  { vendor: 'alibaba', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models', auth: 'bearer', env: 'DISCOVERY_KEY_DASHSCOPE' },
  { vendor: 'zhipu', url: 'https://api.z.ai/api/paas/v4/models', auth: 'bearer', env: 'DISCOVERY_KEY_ZHIPU' },
  { vendor: 'cohere', url: 'https://api.cohere.com/v1/models?page_size=1000', auth: 'bearer', env: 'DISCOVERY_KEY_COHERE' },
];
export const AUX_SOURCES = [
  { id: 'openrouter', kind: 'router', url: 'https://openrouter.ai/api/v1/models' },
  { id: 'litellm', kind: 'dataset', url: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json' },
  { id: 'models.dev', kind: 'dataset', url: 'https://models.dev/api.json' },
  { id: 'helicone', kind: 'dataset', url: 'https://www.helicone.ai/api/llm-costs' },
  // Dec 2026: Artificial Analysis retired the v2 "/data/llms/models" path (HTTP 410 Gone) in favor of
  // "/language/models" (Pro+) / "/language/models/free" (any tier, Free-shape body). The free-shape path
  // accepts Free, Pro or Commercial keys and is what we need (headline indices + pricing), so use it regardless
  // of which tier the configured key actually is - avoids a silent Pro-only 403 if the key is ever a Free key.
  { id: 'artificialanalysis', kind: 'benchmark', url: 'https://artificialanalysis.ai/api/v2/language/models/free', env: 'ARTIFICIAL_ANALYSIS_API_KEY' },
];
// Cloud-hosted catalogs (official, machine-readable, unauthenticated), gated behind
// LEDGER_ENABLE_CLOUD_APIS=1 in the collector -- off by default. Unlike the vendor pages above,
// nobody has run these two against the real endpoints yet in this environment (no outbound network
// access here to verify field names against a live response), so parseAzureRetailPrices and
// parseAwsBedrockPriceList are a first pass against each API's published schema, not a tested one.
// Run the collector with --dry-run after turning the flag on and check the captured records before
// relying on either for real before trusting it for real pricing.
export const CLOUD_API_SOURCES = [
  { id: 'azure-retail', kind: 'cloud_api',
    url: "https://prices.azure.com/api/retail/prices?$filter=serviceName eq 'Cognitive Services' and contains(meterName,'Tokens') and priceType eq 'Consumption'&$top=1000" },
  // Region-specific offer file, fetched directly (skips the region_index.json indirection -- this
  // exact per-region URL shape is AWS's own documented, stable convention for the Price List bulk API).
  { id: 'aws-bedrock', kind: 'cloud_api', url: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json' },
];


// per-token -> per-1M decimal string (exact)
export function perTokenToPerM(v) {
  const n = toScaled(v, RATE_SCALE + 6);
  return n === null ? null : fromScaled(n, RATE_SCALE);
}
export function perMToPerM(v) { const n = toScaled(v, RATE_SCALE); return n === null ? null : fromScaled(n, RATE_SCALE); }
// Per-1K-token price -> per-1M-token price is a *1000 conversion. toScaled(v, scale) encodes v as
// v * 10^scale; fromScaled(n, RATE_SCALE) later decodes at 10^RATE_SCALE. To get an overall *1000 out
// of encode-then-decode, the encode scale must be RATE_SCALE + 3 (three MORE digits than the decode
// scale, so the extra digits are exactly the *1000). This was RATE_SCALE - 3 (three FEWER), which
// decoded to v / 1000 instead -- a 1,000x-low price that combined with another source's own 1000x
// elsewhere in the pipeline into the ~1,000,000x-low prices seen on aws-bedrock (and any other
// source hitting the "1K" branch, e.g. Azure Retail Prices' per-1K meters).
export function perKToPerM(v) { const n = toScaled(v, RATE_SCALE + 3); return n === null ? null : fromScaled(n, RATE_SCALE); }

const dimAtom = (dim, usd, extra = {}) => (usd === null || usd === undefined ? null : {
  dim, usd, tier: extra.tier || null, mod: { batch: !!extra.batch, geo: extra.geo || 'global', ttl: extra.ttl ?? null, svc: extra.svc || 'standard' },
});
const countStr = (v) => (v === null || v === undefined || v === '' ? null : /^\d+$/.test(String(v)) ? String(v) : Number.isFinite(Number(v)) && Number(v) >= 0 ? String(Math.round(Number(v))) : null);
const isoDate = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(n) ? new Date(n).toISOString().slice(0, 10) : null;
};

// ---------- auxiliary JSON parsers ----------
/** Endpoint region of a cloud model id. global.=base price; us./eu./apac.=geo; a bare in-region id is 'regional' only when a global. sibling exists. */
export function regionOf(rawId, channel, hasGlobalSibling = false) {
  const k = String(rawId || '').toLowerCase();
  const tail = k.split('/').pop();
  const p = /^(global|us|eu|apac|jp|au|ca|us-gov)\./.exec(tail)?.[1];
  if (p) return p === 'global' ? 'global' : p;
  const path = /(?:^|\/)((?:us|eu|ap|ca|sa|me|af)-[a-z-]*\d)\//.exec(k)?.[1];
  if (path) return path;
  if (hasGlobalSibling && /^cloud:/.test(channel || '') && /^[a-z0-9-]+\.[a-z]/.test(tail)) return 'regional';
  return 'global';
}
const globalSiblings = (ids) => new Set(ids.map((x) => String(x).toLowerCase().split('/').pop()).filter((t) => t.startsWith('global.')).map((t) => t.slice(7)));
const bareTail = (x) => String(x).toLowerCase().split('/').pop().replace(/^(?:us|eu|apac|jp|au|ca|us-gov)\./, '');

const endOfDate = (v) => {
  const s = String(v || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const t = Date.parse(`${s}T00:00:00Z`); return Number.isFinite(t) ? new Date(t + 86400e3).toISOString() : null; }
  const t = Date.parse(s); return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export function parseOpenRouter(json) {
  const out = [];
  for (const m of json?.data || []) {
    if (!m?.id || typeof m.id !== 'string') continue;
    const p = m.pricing || {};
    const vendor = canonicalVendor(m.id.split('/')[0]) || vendorFromModelName(m.id);
    const mods = idModifiers(m.id);
    const dims = [
      dimAtom('input', perTokenToPerM(p.prompt), { batch: mods.batch }), dimAtom('output', perTokenToPerM(p.completion), { batch: mods.batch }),
      dimAtom('cache_read', perTokenToPerM(p.input_cache_read), { batch: mods.batch }), dimAtom('cache_write', perTokenToPerM(p.input_cache_write), { batch: mods.batch }),
    ].filter(Boolean);
    out.push({ raw_id: m.id, vendor, model_id: canonicalId(m.id.replace(/:(batch|free|thinking|extended|beta)$/, ''), vendor), name: m.name || null,
      channel: mods.free ? 'router:openrouter-free' : 'router:openrouter', context_window: countStr(m.context_length),
      max_output: countStr(m.top_provider?.max_completion_tokens), release_date: isoDate(m.created),
      modalities: { input: m.architecture?.input_modalities || null, output: m.architecture?.output_modalities || null }, dims, passthrough: true,
      ...(m.expiration_date ? { expiration_date: String(m.expiration_date) } : {}) });
    // A free variant with a published expiration stops being priced at $0 after it (end of that day UTC for a date).
    if (mods.free && m.expiration_date) { const v = endOfDate(m.expiration_date); if (v) for (const d of dims) d.valid_until = v; }
  }
  return out;
}

// ---------- cloud-hosted catalogs (first pass, see CLOUD_API_SOURCES) ----------
// Azure Retail Prices: a flat array of meter records. Each GenAI model usually shows up as two or
// three meters (Input Tokens / Output Tokens / Cached Tokens) priced per some unitOfMeasure ("1K"
// or "1M" are both seen on this API across services) -- parsed from unitOfMeasure itself rather
// than assumed, since that has not been checked against a live response here.
// Confirmed against a real response (Dec 2026): serviceName is "Foundry Models", not "Cognitive
// Services" -- the first version of this parser filtered on the wrong value and matched nothing.
// armSkuName/skuName here are heavily abbreviated internal codes ("5 pp inp Dz", "6-astraMI LoCo Cd
// Inp Std Gl") that mix model, tier (priority/standard), region (data-zone/global), long-context and
// cached-discount flags with no stable delimiter -- not reliably decomposable from outside. Rather
// than guess at a split and risk mislabeling (already happened once with the Bedrock parser below),
// this stays deliberately narrow: only the plain "<ProductName> (Input|Output) Tokens" shape, no
// batch/priority/data-zone/long-context/audio/realtime meters, so it UNDER-collects on purpose
// instead of collecting confidently-wrong prices.
export function parseAzureRetailPrices(json) {
  const out = [];
  const byModel = new Map();
  for (const item of json?.Items || json?.items || []) {
    const meter = String(item?.meterName || '');
    const product = String(item?.productName || '');
    if (!/^Azure OpenAI\b/i.test(product) || /\bMedia\b/i.test(product)) continue; // Media = by-the-hour/audio/realtime, not per-token text
    if (!/\bTokens?\b/i.test(meter)) continue;
    if (/\b(batch|priority|prty|data\s*-?zone|dz|long\s*-?co|cd|realtime|rt|audio|video|image)\b/i.test(meter)) continue; // ambiguous qualifier -> skip rather than guess
    const dimWord = /\b(input|inp|output|outp)\b/i.exec(meter)?.[1]?.toLowerCase();
    const dim = /^inp/.test(dimWord || '') ? 'input' : /^outp/.test(dimWord || '') ? 'output' : null;
    if (!dim) continue;
    const price = Number(item?.retailPrice);
    if (!Number.isFinite(price) || price < 0) continue;
    const unit = String(item?.unitOfMeasure || '1K').toUpperCase();
    const perM = /1\s*M/.test(unit) ? perMToPerM(price) : /1\s*K/.test(unit) ? perKToPerM(price) : /^1\b/.test(unit) ? perTokenToPerM(price) : perKToPerM(price);
    if (perM === null) continue;
    // The model name itself still has to come from the meter text (strip the dim word, unit, and
    // "Tokens"/"Gl"/"Global" tail we already required); if nothing recognizable is left, skip.
    const bare = meter.replace(/\b(input|inp|output|outp)\b/i, '').replace(/\b(1M|1K)\s*Tokens?\b/i, '').replace(/\bTokens?\b/i, '')
      .replace(/\b(Gl|Global)\b/gi, '').replace(/\s+/g, ' ').trim();
    if (!bare) continue;
    const vendor = vendorFromModelName(bare) || 'openai'; // this product line is Azure OpenAI only (Media excluded above)
    const modelId = canonicalId(modelSlug(bare), vendor);
    if (!byModel.has(modelId)) byModel.set(modelId, { raw_id: String(item?.armSkuName || meter), vendor, model_id: modelId, name: bare, channel: 'cloud:azure', dims: [], passthrough: true });
    byModel.get(modelId).dims.push(dimAtom(dim, perM));
  }
  for (const rec of byModel.values()) { rec.dims = rec.dims.filter(Boolean); if (rec.dims.length) out.push(rec); }
  return out;
}

// Confirmed against a real offer file (Dec 2026). The useful attributes are: attr.model (clean
// display name, e.g. "GLM 4.7", "Nova 2.0 Pro" -- no slug decoding needed), attr.provider (clean
// vendor label, e.g. "Z AI", "Google"; absent for Amazon's own models, where vendorFromModelName
// already recognizes "nova"/"titan"), attr.inferenceType (the real input/output signal -- NOT
// attr.feature, which is almost always the constant "On-demand Inference" and matches nothing
// useful; using it as the primary signal is what produced the earlier zhipu/glm mislabeling and the
// ~1,000,000x-off price, since the function silently fell through to attr.usagetype instead and
// picked up the wrong number alongside it), and attr.service_tier (batch/priority/standard).
// Modality-qualified counters (video/image/audio/document tokens) are excluded: a different priced
// thing than plain text input/output, and would otherwise merge into the same dim.
export function parseAwsBedrockPriceList(json) {
  const out = [];
  const byModel = new Map();
  const products = json?.products || {};
  const onDemand = json?.terms?.OnDemand || {};
  for (const [sku, product] of Object.entries(products)) {
    const attr = product?.attributes || {};
    const itype = String(attr.inferenceType || '').toLowerCase();
    if (!/\btokens?\b/.test(itype) || /video|image|audio|document/.test(itype)) continue;
    const dim = /^input/.test(itype) ? 'input' : /^output/.test(itype) ? 'output' : /cache\s*write/.test(itype) ? 'cache_write' : /cache\s*read|cache\s*hit/.test(itype) ? 'cache_read' : null;
    if (!dim) continue;
    const rawName = String(attr.model || '').trim();
    if (!rawName) continue;
    const dims = Object.values(onDemand[sku] || {}).flatMap((term) => Object.values(term?.priceDimensions || {}));
    const usd = dims.map((d) => Number(d?.pricePerUnit?.USD)).find((n) => Number.isFinite(n) && n >= 0);
    if (usd === undefined) continue;
    const unit = String(dims[0]?.unit || '1K').toUpperCase();
    const perM = /1\s*M/.test(unit) ? perMToPerM(usd) : /1\s*K/.test(unit) ? perKToPerM(usd) : perTokenToPerM(usd);
    if (perM === null) continue;
    const vendor = canonicalVendor(attr.provider) || vendorFromModelName(rawName);
    if (!vendor) continue;
    const tier = String(attr.service_tier || 'standard').toLowerCase();
    const modelId = canonicalId(modelSlug(rawName), vendor);
    const key = modelId + (tier !== 'standard' ? ':' + tier : '');
    if (!byModel.has(key)) byModel.set(key, { raw_id: rawName, vendor, model_id: modelId, name: rawName, channel: 'cloud:aws-bedrock', dims: [], passthrough: true });
    byModel.get(key).dims.push(dimAtom(dim, perM, { batch: tier === 'batch', svc: tier === 'priority' ? 'priority' : 'standard' }));
  }
  for (const rec of byModel.values()) { rec.dims = rec.dims.filter(Boolean); if (rec.dims.length) out.push(rec); }
  return out;
}

export function parseLiteLLM(json) {
  const out = [];
  const gs = globalSiblings(Object.keys(json || {}));
  for (const [key, v] of Object.entries(json || {})) {
    if (key === 'sample_spec' || !v || typeof v !== 'object') continue;
    if (v.mode && !['chat', 'completion', 'responses', undefined].includes(v.mode)) continue;
    const provider = v.litellm_provider || key.split('/')[0];
    const bare = key.includes('/') ? key.split('/').slice(1).join('/') : key;
    const vendor = vendorFromModelName(modelSlug(bare)) || canonicalVendor(provider);
    const mods = idModifiers(bare);
    const channel = classifyChannel(provider, vendor);
    const dims = [];
    const tiers = new Map(); // threshold -> {input, output, cache_read, cache_write}
    for (const [k, val] of Object.entries(v)) {
      const t = /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)_above_(\d+)(k|m)?_tokens$/.exec(k);
      if (t) { const thr = String(BigInt(t[2]) * (t[3] === 'k' ? 1000n : t[3] === 'm' ? 1000000n : 1n)); const e = tiers.get(thr) || {}; e[t[1]] = val; tiers.set(thr, e); }
    }
    const thresholds = [...tiers.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    const firstThr = thresholds[0] || null;
    const baseTier = firstThr ? { basis: 'prompt_tokens', gt: null, lte: firstThr } : null;
    const has1h = v.cache_creation_input_token_cost_above_1hr != null;
    const push = (dim, field, extra = {}) => { const a = dimAtom(dim, perTokenToPerM(v[field]), { tier: baseTier, ...extra }); if (a) dims.push(a); };
    push('input', 'input_cost_per_token', { batch: mods.batch }); push('output', 'output_cost_per_token', { batch: mods.batch });
    push('cache_read', 'cache_read_input_token_cost'); push('cache_write', 'cache_creation_input_token_cost', { ttl: has1h ? '5m' : null });
    if (has1h) push('cache_write', 'cache_creation_input_token_cost_above_1hr', { ttl: '1h' });
    if (v.input_cost_per_token_batches != null) dims.push(dimAtom('input', perTokenToPerM(v.input_cost_per_token_batches), { batch: true, tier: baseTier }));
    if (v.output_cost_per_token_batches != null) dims.push(dimAtom('output', perTokenToPerM(v.output_cost_per_token_batches), { batch: true, tier: baseTier }));
    thresholds.forEach((thr, i) => {
      const e = tiers.get(thr); const tier = { basis: 'prompt_tokens', gt: thr, lte: thresholds[i + 1] || null };
      const map = { input_cost_per_token: 'input', output_cost_per_token: 'output', cache_read_input_token_cost: 'cache_read', cache_creation_input_token_cost: 'cache_write' };
      for (const [f, dim] of Object.entries(map)) if (e[f] != null) dims.push(dimAtom(dim, perTokenToPerM(e[f]), { tier, ttl: dim === 'cache_write' && has1h ? '5m' : null }));
    });
    // Regional endpoints (Bedrock us./eu./apac., in-region ids, region paths) carry their own price, e.g. a 10% premium over global.
    const region = regionOf(key, channel, gs.has(bareTail(key)));
    if (region !== 'global') for (const d of dims) if (d) d.mod.geo = region;
    out.push({ raw_id: key, vendor, model_id: canonicalId(bare, vendor), name: null, channel, context_window: countStr(v.max_input_tokens ?? v.max_tokens),
      max_output: countStr(v.max_output_tokens), release_date: null, dims: dims.filter(Boolean),
      tier_thresholds: thresholds, modalities: { input: v.supports_vision ? ['text', 'image'] : ['text'], output: ['text'] } });
  }
  return out;
}

export function parseModelsDev(json) {
  const out = [];
  const gs = globalSiblings(Object.values(json || {}).flatMap((pv) => Object.entries(pv?.models || {}).map(([mid, m]) => m?.id || mid)));
  for (const [pid, prov] of Object.entries(json || {})) {
    for (const [mid, m] of Object.entries(prov?.models || {})) {
      const bare = m.id || mid;
      const vendor = vendorFromModelName(modelSlug(bare)) || canonicalVendor(pid);
      const channel = classifyChannel(pid, vendor);
      const c = m.cost || {};
      const tierKey = Object.keys(c).find((k) => /^context_over_(\d+)(k|m)?$/.test(k));
      let thr = null;
      if (tierKey) { const t = /^context_over_(\d+)(k|m)?$/.exec(tierKey); thr = String(BigInt(t[1]) * (t[2] === 'k' ? 1000n : t[2] === 'm' ? 1000000n : 1n)); }
      const baseTier = thr ? { basis: 'prompt_tokens', gt: null, lte: thr } : null;
      const dims = [dimAtom('input', perMToPerM(c.input), { tier: baseTier }), dimAtom('output', perMToPerM(c.output), { tier: baseTier }),
        dimAtom('cache_read', perMToPerM(c.cache_read), { tier: baseTier }), dimAtom('cache_write', perMToPerM(c.cache_write), { tier: baseTier })];
      if (thr) { const o = c[tierKey] || {}; const tier = { basis: 'prompt_tokens', gt: thr, lte: null };
        dims.push(dimAtom('input', perMToPerM(o.input), { tier }), dimAtom('output', perMToPerM(o.output), { tier }), dimAtom('cache_read', perMToPerM(o.cache_read), { tier }), dimAtom('cache_write', perMToPerM(o.cache_write), { tier })); }
      const region = regionOf(bare, channel, gs.has(bareTail(bare)));
      if (region !== 'global') for (const d of dims) if (d) d.mod.geo = region;
      out.push({ raw_id: `${pid}/${bare}`, vendor, model_id: canonicalId(bare, vendor), name: m.name || null, channel,
        context_window: countStr(m.limit?.context), max_output: countStr(m.limit?.output), release_date: isoDate(m.release_date),
        modalities: m.modalities || null, dims: dims.filter(Boolean), tier_thresholds: thr ? [thr] : [] });
    }
  }
  return out;
}

export function parseHelicone(json) {
  const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  const out = [];
  for (const r of rows) {
    if (!r?.model || r.operator === 'includes') continue; // pattern rows are not model identities
    const vendor = vendorFromModelName(modelSlug(r.model)) || canonicalVendor(r.provider);
    const channel = classifyChannel(r.provider, vendor);
    const dims = [dimAtom('input', perMToPerM(r.input_cost_per_1m)), dimAtom('output', perMToPerM(r.output_cost_per_1m)),
      dimAtom('cache_read', perMToPerM(r.prompt_cache_read_per_1m)), dimAtom('cache_write', perMToPerM(r.prompt_cache_write_per_1m))].filter(Boolean);
    out.push({ raw_id: `${r.provider}/${r.model}`, vendor, model_id: canonicalId(r.model, vendor), name: null, channel, dims });
  }
  return out;
}

export function parseArtificialAnalysis(json) {
  const out = [];
  for (const m of json?.data || []) {
    const vendor = canonicalVendor(m.model_creator?.slug || m.model_creator?.name) || vendorFromModelName(m.slug);
    const ev = m.evaluations || {};
    out.push({ raw_id: m.slug || m.id, vendor, model_id: canonicalId(m.slug || m.name, vendor), name: m.name || null, channel: null, dims: [],
      release_date: isoDate(m.release_date),
      quality: { intelligence_index: ev.artificial_analysis_intelligence_index ?? null, coding_index: ev.artificial_analysis_coding_index ?? null,
        // performance.* (median_*) is retired (null from Dec 10, 2026); performance_v3 headline mean is the live field now.
        output_tokens_per_second: m.performance_v3?.mean_output_tokens_per_second ?? m.median_output_tokens_per_second ?? null, source: 'artificialanalysis' } });
  }
  return out;
}

export function parseVendorModelList(vendor, json) {
  const list = json?.data || json?.models || [];
  return list.filter((m) => m && (m.id || m.name)).map((m) => {
    const raw = String(m.id || m.name).replace(/^models\//, '');
    return { raw_id: raw, vendor, model_id: canonicalId(raw, vendor), name: m.display_name || m.displayName || m.name || null,
      channel: null, dims: [], release_date: isoDate(m.created_at || m.created), context_window: countStr(m.inputTokenLimit ?? m.context_window ?? m.context_length),
      max_output: countStr(m.outputTokenLimit ?? m.max_output_tokens), discovery: true };
  });
}

// ---------- vendor HTML tables ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", ndash: '-', mdash: '-', le: '<=', ge: '>=', times: 'x' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+\d*);/gi, (m, e) => (ENT[e.toLowerCase()] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : m)));
const TAG = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g; // tags whose quoted attributes may contain '>'
const textOf = (html) => decode(html.replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n')
  .replace(/<(p|div|li|h\d|ul|ol)\b/gi, '\n$&').replace(/<\/(p|div|li|span|h\d|td|th|tr|sup|a)>/gi, '$&\n').replace(TAG, ' ')).replace(/[ \t\f\r]+/g, ' ').replace(/ *\n */g, '\n').trim();
const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
const cleanHeading = (h) => firstLine(textOf(h)).replace(/\s*(link|#|¶)$/i, '').trim();
const SVC_WORDS = /^(standard|batch|flex|priority|fast|ultrafast|scale|off-?peak|peak)$/i;
// Pane ids such as "long", "long-context", "radix-:r1:-content-long".
const CTX_PANE = /^(?:[^"]*?-(?:content|panel|pane)-)?(short|long)(?:[-_ ]?context)?$/i;
// "Use Short for up to 272,000 input tokens. Above that, use Long ..."
const SHORT_UP_TO = /use\s+short\s+(?:pricing\s+|rates\s+)?for\s+(?:prompts\s+)?up\s+to\s+([0-9][0-9,]*)\s*(k)?\s*(?:input\s+)?tokens/i;
const shortBoundary = (text) => { const m = SHORT_UP_TO.exec(text); return m ? String(Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)) : null; };

/**
 * Convert Markdown / Markdoc (docs sites that publish page.md) into minimal HTML: headings, pipe tables,
 * Markdoc {% table %} blocks (rows split by ---, cells by "* ") and {% tab title="…" %} panes.
 */
export function markdownToHtml(md) {
  if (/<table[\s>]/i.test(String(md || ''))) {
    return String(md).replace(/\r/g, '').replace(/^\s*(#{1,4})\s+(.*?)\s*(\{#[^}]*\})?\s*$/gm, (_, h, t) => `<h${h.length}>${t.replace(/[*`]+/g, '').trim()}</h${h.length}>`);
  }
  const esc = (t) => String(t).replace(/\\([$|*_])/g, '$1').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&lt;br\s*\/?&gt;/gi, '<br>');
  const inline = (t) => esc(String(t).replace(/\{%\s*sup\s*%\}[\s\S]*?\{%\s*\/sup\s*%\}/g, '').replace(/\{%[^%]*%\}/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]+/g, '').trim());
  const lines = String(md || '').replace(/\r/g, '').split('\n'); const out = [];
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h = /^\s*(#{1,4})\s+(.*)$/.exec(l);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    const tab = /\{%\s*tab\b[^%]*?\b(?:title|label|name)=["']([^"']+)["']/.exec(l);
    if (tab) { out.push(`<div data-value="${esc(tab[1].toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-+|-+$/g, ''))}">`); continue; }
    if (/\{%\s*\/tab\s*%\}/.test(l)) { out.push('</div>'); continue; }
    if (/\{%\s*table\b[^%]*%\}/.test(l)) {
      const rows = []; let row = [], cell = null;
      for (i++; i < lines.length && !/\{%\s*\/table\s*%\}/.test(lines[i]); i++) {
        const t = lines[i];
        if (/^\s*---\s*$/.test(t)) { if (cell !== null) row.push(cell); if (row.length) rows.push(row); row = []; cell = null; continue; }
        const c = /^\s*\*\s+(.*)$/.exec(t);
        if (c) { if (cell !== null) row.push(cell); cell = c[1]; } else if (cell !== null && t.trim()) cell += '\n' + t.trim();
      }
      if (cell !== null) row.push(cell); if (row.length) rows.push(row);
      out.push(`<table>${rows.map((r, k) => `<tr>${r.map((x) => `<t${k ? 'd' : 'h'}>${x.split('\n').map(inline).join('<br>')}</t${k ? 'd' : 'h'}>`).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      const rows = [`<tr>${cells(l).map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`]; i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(`<tr>${cells(lines[i]).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`); i++; }
      i--; out.push(`<table>${rows.join('')}</table>`); continue;
    }
    if (l.trim() && !/^\s*\{%[^%]*%\}\s*$/.test(l)) out.push(`<p>${inline(l)}</p>`);
  }
  return out.join('\n');
}

export function extractTables(html) {
  const tables = [];
  const re = /<table[\s\S]*?<\/table>/gi; let m;
  while ((m = re.exec(html))) {
    const near = html.slice(Math.max(0, m.index - 4000), m.index);
    const far = html.slice(Math.max(0, m.index - 60000), m.index);
    const heads = [...far.matchAll(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((h) => cleanHeading(h[2])).filter(Boolean);
    // Tab/pane of this table: the nearest service-tier marker before it (data-value="batch", props {"tier":[0,"batch"]}, …).
    let tab = null, at = -1;
    for (const mm of far.matchAll(/(?:data-value|data-state|data-tab|aria-label|value)="([A-Za-z-]{3,32})"|(?:"|&quot;)tier(?:"|&quot;):\[0,(?:"|&quot;)([A-Za-z-]{3,32})(?:"|&quot;)/g)) {
      const v = (mm[1] || mm[2] || '').toLowerCase();
      // Pane ids carry the tier as a word: "flex", "flex-tier", "standard-paid", "off-peak".
      const word = /off-?peak/.test(v) ? 'off-peak' : v.split('-').find((x) => SVC_WORDS.test(x));
      if (word && mm.index > at && !far.slice(mm.index).includes('</table>')) { at = mm.index; tab = word; } // marker must belong to this table's pane
    }
    // Context-length pane (Short / Long): the nearest pane marker before the table, never a tab trigger button.
    let ctx = null, cat = -1;
    for (const mm of far.matchAll(/(?:data-value|data-state|data-tab|data-context|aria-label|value|id)="([^"<>]{0,80})"|(?:"|&quot;)(?:context|contextLength|length|ctx|window)(?:"|&quot;):\[0,(?:"|&quot;)(short|long)(?:"|&quot;)/gi)) {
      const v = CTX_PANE.exec(mm[1] ?? mm[2] ?? '')?.[1]?.toLowerCase();
      if (!v || mm.index <= cat || far.slice(mm.index).includes('</table>')) continue;
      const lt = far.lastIndexOf('<', mm.index), tagEnd = far.indexOf('>', mm.index);
      const tag = far.slice(lt, tagEnd < 0 ? undefined : tagEnd + 1);
      if (mm[1] !== undefined && (/^<(button|a|li|option|h[1-6]|section)\b/i.test(tag) || /role="tab"|aria-selected=|aria-controls=/i.test(tag))) continue;
      cat = mm.index; ctx = v;
    }
    const context = textOf(near.slice(-1500)).replace(/\n/g, ' ');
    const grid = []; const pending = [];
    for (const r of m[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const cells = [...r[0].matchAll(/<t([hd])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/t\1>/gi)].map((c) => ({
        text: textOf(c[3]), head: c[1] === 'h',
        cs: Math.min(12, Number(/colspan="?(\d+)/i.exec(c[2])?.[1] || 1)), rs: Math.min(50, Number(/rowspan="?(\d+)/i.exec(c[2])?.[1] || 1)) }));
      if (!cells.length) continue;
      const row = []; let col = 0, k = 0;
      while (k < cells.length || pending.slice(col).some((p) => p && p.left > 0)) {
        if (pending[col] && pending[col].left > 0) { row[col] = pending[col].cell; pending[col].left--; col++; continue; }
        if (k >= cells.length) { col++; if (col > 60) break; continue; }
        const c = cells[k++];
        for (let j = 0; j < c.cs; j++) { row[col + j] = c; if (c.rs > 1) pending[col + j] = { cell: c, left: c.rs - 1 }; }
        col += c.cs;
      }
      grid.push(Array.from({ length: row.length }, (_, i) => row[i] || { text: '', head: false }));
    }
    tables.push({ heading: heads[heads.length - 1] || '', headings: heads.slice(-3), context, tab, ctx, rows: grid });
  }
  return tables;
}

const DIM_RULES = [
  ['cache_storage_hour', /(storage)/i],
  ['cache_read', /(cache[sd]?\s*(hit|read|input)|cached\s*input|hits?\s*(&|and)\s*refresh|cache\s*hit|context\s*caching|cache\s*price|缓存(输入|命中|读取))/i],
  ['cache_write', /(cache\s*(write|creation)|cache\s*writes?|\bwrites?\b|缓存写入)/i],
  ['output', /(output|completion|输出)/i],
  ['input', /(input|prompt|输入)/i],
];
const UNIT = { m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm', h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', d: 'd', day: 'd', days: 'd' };
function ttlFrom(l) {
  if (/one hour/i.test(l)) return '1h';
  const m = /(\d+)\s*-?\s*(minutes?|mins?|hours?|hrs?|days?|m|h|d)\b/i.exec(l);
  return m ? `${Number(m[1])}${UNIT[m[2].toLowerCase()]}` : null;
}
/** Map a row/column label to {dim, ttl}. TTLs are read from the label itself (5m, 1h, 30m, 12h, …). */
export function dimFromLabel(label) {
  const l = String(label || '');
  if (/\bfree\b/i.test(l) && !/paid/i.test(l)) return null;
  for (const [dim, re] of DIM_RULES) if (re.test(l)) {
    if (dim === 'cache_write' && !/(cache|write|缓存)/i.test(l)) continue;
    return { dim, ttl: dim === 'cache_write' ? ttlFrom(l) : null };
  }
  return null;
}

const NUM = String.raw`([0-9]+(?:[.,][0-9]+)*)\s*(k|m|thousand|million)?`;
function thresholdFrom(text) {
  const m = new RegExp(String.raw`(<=|≤|>=|≥|<|>|up to|under|below|less than|over|above|greater than|more than|exceeding|reaches|at least)\s*${NUM}\s*(?:(?:input|prompt|context)\s*)?tokens?`, 'i').exec(text);
  if (!m) return null;
  let n = Number(m[2].replace(/,/g, '')); const u = (m[3] || '').toLowerCase();
  if (u === 'k' || u === 'thousand') n *= 1e3; if (u === 'm' || u === 'million') n *= 1e6;
  if (!Number.isFinite(n) || n <= 0) return null;
  n = Math.round(n);
  const op = m[1].toLowerCase();
  // Tiers are stored as gt/lte. "< N" and ">= N" put the boundary at N-1; "<= N", "up to N", "> N", "over N" at N.
  if (op === '<' || op === 'under' || op === 'below' || op === 'less than') return { threshold: String(n - 1), side: 'lte' };
  if (op === '>=' || op === '≥' || op === 'reaches' || op === 'at least') return { threshold: String(n - 1), side: 'gt' };
  if (op === '<=' || op === '≤' || op === 'up to') return { threshold: String(n), side: 'lte' };
  return { threshold: String(n), side: 'gt' };
}
function unitScale(text) { if (/per\s*1\s*k\b|\/\s*1k\b|per\s*thousand/i.test(text)) return 'k'; return 'm'; }
const nonTokenUnit = (t) => /\$\s*[0-9.,]+\s*(?:\/|per)\s*(?:1\s*)?(?:minute|min|second|sec|hour|hr|image|call|request|page|char|query|search)/i.test(t) && !/tokens?\s*per\s*hour/i.test(t);

/** Parse one cell into [{usd, tier}] (one or more prices with optional context-size conditions). */
export function parsePriceCell(text, columnText = '') {
  const t = String(text || '');
  if (!/\$|usd|¥|￥/i.test(t)) return [];
  if (nonTokenUnit(t)) return []; // per-minute / per-call prices are not token rates
  const parts = [...t.matchAll(/(?:\$|usd\s*)\s*([0-9]+(?:\.[0-9]+)?)/gi)];
  if (!parts.length) return [];
  const scale = unitScale(t + ' ' + columnText);
  const out = [];
  parts.forEach((p, i) => {
    const seg = t.slice(p.index, i + 1 < parts.length ? parts[i + 1].index : undefined);
    const thr = thresholdFrom(seg) || (parts.length === 1 ? thresholdFrom(columnText) : null);
    const usd = scale === 'k' ? perKToPerM(p[1]) : perMToPerM(p[1]);
    if (usd !== null) out.push({ usd, thr });
  });
  const tiered = out.filter((o) => o.thr);
  if (tiered.length >= 2 || (tiered.length === 1 && out.length === 2)) {
    const thr = (tiered.find((o) => o.thr.side === 'lte') || tiered[0]).thr.threshold;
    return out.map((o, i) => ({ usd: o.usd, tier: o.thr?.side === 'gt' || (!o.thr && i > 0) ? { basis: 'prompt_tokens', gt: thr, lte: null } : { basis: 'prompt_tokens', gt: null, lte: thr } }));
  }
  if (out.length === 1 && out[0].thr) return [{ usd: out[0].usd, tier: out[0].thr.side === 'gt' ? { basis: 'prompt_tokens', gt: out[0].thr.threshold, lte: null } : { basis: 'prompt_tokens', gt: null, lte: out[0].thr.threshold } }];
  return out.length ? [{ usd: out[0].usd, tier: null }] : [];
}

function svcFrom(text) {
  const t = String(text || '').toLowerCase();
  if (/off-?peak/.test(t)) return { batch: false, svc: 'off_peak' };
  if (/\bbatch\b/.test(t)) return { batch: true, svc: 'standard' };
  for (const s of ['ultrafast', 'fast', 'flex', 'priority', 'scale']) if (new RegExp(`\\b${s}\\b`).test(t)) return { batch: false, svc: s };
  return { batch: false, svc: 'standard' };
}
const modelLabelOk = (label, vendor) => {
  const l = firstLine(label).toLowerCase();
  if (!l || l.length > 80 || /^(model|models|name|feature|features|tier|price|pricing|context|input|output|category|modality|details?)\b/.test(l)) return false;
  if (vendorFromModelName(modelSlug(l)) === vendor) return true;
  return /\d/.test(l) && !/(tier|price|pricing|per\b|usd|tokens?|free|paid|cost|batch|cache|input|output|\$|https?:)/i.test(l);
};
const cleanName = (label) => firstLine(label).replace(/\(.*?\)|（.*?）|\*|†|‡|\bnew$|\bdeprecated$/gi, '').trim();
function countFrom(text) {
  const m = /([0-9][0-9,.]*)\s*(k|m|b|thousand|million)?\b/i.exec(String(text || '').replace(/maximum:?/i, ''));
  if (!m) return null; let n = Number(m[1].replace(/,/g, '')); const u = (m[2] || '').toLowerCase();
  n *= u === 'k' || u === 'thousand' ? 1e3 : u === 'm' || u === 'million' ? 1e6 : u === 'b' ? 1e9 : 1;
  return Number.isFinite(n) && n > 0 ? String(Math.round(n)) : null;
}

/** Turn vendor pricing tables into records. Layouts: models as rows, models as columns, or one model per heading. */
export function parseVendorPricingHtml(vendor, html) {
  const records = new Map();
  const rec = (label) => {
    const name = cleanName(label); if (!name || isCompoundLabel(name)) return null;
    const id = canonicalId(name, vendor);
    if (!id || !id.startsWith(vendor + '/')) return null;
    if (!records.has(id)) records.set(id, { raw_id: name, vendor, model_id: id, name, channel: `vendor:${vendor}`, dims: [], aliases: [] });
    return records.get(id);
  };
  const add = (label, d, cells, mod, modality, geo) => {
    const r = rec(label); if (!r || !d) return;
    const dim = modality && !/^text$/i.test(modality) ? `${modality.toLowerCase().replace(/[^a-z]+/g, '_')}_${d.dim}` : d.dim;
    for (const p of cells) r.dims.push({ dim, usd: p.usd, tier: paneTier || p.tier, mod: { batch: mod.batch, geo: geo || 'global', ttl: d.ttl, svc: mod.svc }, ...(paneTier ? { ctx_pane: 'long' } : {}) });
  };
  // Long-context pane: its rates apply above the boundary stated on the page ("Use Short for up to N tokens").
  const boundary = shortBoundary(textOf(html).replace(/\n/g, ' '));
  let paneTier = null;
  const meta = (label, rowLabel, value) => {
    const r = rec(label); if (!r) return;
    if (/context\s*(length|window)|上下文/i.test(rowLabel)) r.context_window = countFrom(value) || r.context_window;
    else if (/max(imum)?\s*output|最大输出/i.test(rowLabel)) r.max_output = countFrom(value) || r.max_output;
    else if (/model\s*version|snapshot/i.test(rowLabel) && value && value.length < 60) r.aliases.push(firstLine(value));
  };
  for (const t of extractTables(html)) {
    if (t.rows.length < 2) continue;
    // Fine-tuning / training price tables are a different product line from base inference pricing
    // (fine-tuned inference typically costs more than the base model -- observed 2026-12-20 for
    // OpenAI's gpt-4.1 table: $3/$12 fine-tuning inference folded into the base vendor:openai chat
    // channel, where every independent aggregator agreed on the real base rate of $2/$8). Never let
    // a table under a Fine-tuning heading overwrite the base model's standard chat-completion price.
    if (t.headings.some((h) => /fine-?tun(e|ing)/i.test(h))) continue;
    // Only pages that state the Short boundary in prose use Short/Long panes; elsewhere tiers come from the rows.
    paneTier = t.ctx === 'long' && boundary ? { basis: 'prompt_tokens', gt: boundary, lte: null } : null;
    let hdrRows = 1;
    // A row of <th> cells is a header row only if it carries no price (Google marks the first price row with <th>).
    while (hdrRows < Math.min(3, t.rows.length - 1) && t.rows[hdrRows].every((c) => c.head) && !t.rows[hdrRows].some((c) => /\$\s*[0-9]/.test(c.text))) hdrRows++;
    const width = Math.max(...t.rows.map((r) => r.length));
    const header = Array.from({ length: width }, (_, i) => [...new Set(t.rows.slice(0, hdrRows).map((r) => r[i]?.text || ''))].join(' ').replace(/\n/g, ' ').trim());
    const body = t.rows.slice(hdrRows);
    const tableMod = svcFrom(`${t.tab || ''} ${t.headings.slice(-1).join(' ')}`);
    const colDims = header.map(dimFromLabel);
    // Layout A: models as rows
    if (colDims.filter(Boolean).length >= 2) {
      const modelCol = Math.max(0, header.findIndex((h, i) => !colDims[i] && /^(model|name)\b/i.test(h)));
      const modalityCol = header.findIndex((h) => /modality/i.test(h));
      // Some vendor pages (e.g. Alibaba Model Studio) list the SAME model multiple times in this
      // layout, once per "Service Deployment Scope" (International / Global / the Chinese mainland /
      // Hong Kong (China) / ...) -- each a genuinely different price, not a newer/older value of the
      // same one. Without reading this column, those rows silently overwrote each other and looked
      // like the price had jumped 3x+ overnight (caught as a false LARGE_MOVE_UNCONFIRMED on
      // 2026-12-23). Fold the scope into geo so each stays its own record instead of colliding.
      const scopeCol = header.findIndex((h) => /service\s*deployment\s*scope/i.test(h));
      const geoFrom = (text) => { const s = String(text || '').trim(); if (!s) return null;
        return s.toLowerCase().replace(/\(china\)/g, '').replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '') || null; };
      for (const r of body) {
        if (!modelLabelOk(r[modelCol]?.text, vendor)) continue;
        const rowCond = r.map((c) => c.text).find((x) => thresholdFrom(x)) || '';
        const rowThr = rowCond ? thresholdFrom(rowCond) : null;
        const rowCondText = rowThr ? (rowThr.side === 'lte' ? `up to ${rowThr.threshold} tokens` : `over ${rowThr.threshold} tokens`) : '';
        const modality = modalityCol >= 0 ? firstLine(r[modalityCol]?.text) : null;
        const geo = scopeCol >= 0 ? geoFrom(r[scopeCol]?.text) : null;
        r.forEach((c, i) => { if (i !== modelCol && colDims[i] && c !== r[i - 1]) add(r[modelCol].text, colDims[i], parsePriceCell(c.text, `${header[i]} ${rowCondText}`), tableMod, modality, geo); });
      }
      continue;
    }
    // Layout B: models as columns (row labels may span several leading columns)
    const before = [...records.values()].reduce((n, x) => n + x.dims.length, 0);
    const seen = new Set(); const modelCols = [];
    header.forEach((h, i) => { if (i && modelLabelOk(h, vendor) && !seen.has(h)) { seen.add(h); modelCols.push(i); } });
    if (modelCols.length) {
      const first = modelCols[0];
      for (const r of body) {
        const rowLabel = [...new Set(r.slice(0, first).map((c) => c.text.replace(/\n/g, ' ')))].join(' ');
        const d = dimFromLabel(rowLabel);
        const mod = svcFrom(`${t.tab || ''} ${rowLabel}`);
        for (const ci of modelCols) {
          const cell = r[ci]?.text || '';
          if (d) add(header[ci], d, parsePriceCell(cell, rowLabel), mod, null); else meta(header[ci], rowLabel, cell);
        }
      }
      if ([...records.values()].reduce((n, x) => n + x.dims.length, 0) > before) continue;
    }
    // Layout C: one model per heading, feature rows, paid column
    if (modelLabelOk(t.heading, vendor)) {
      const paidCol = header.findIndex((h, i) => i > 0 && /paid|standard|price|cost/i.test(h) && !/free/i.test(h));
      const col = paidCol > 0 ? paidCol : width - 1;
      // Vendor free tier (e.g. Google AI Studio "Free Tier" column): recorded as a fact about the model, never as $0
      // prices on the paid channel. Only the standard pane counts; "Not available" means no free tier.
      const freeCol = header.findIndex((h, i) => i > 0 && /free/i.test(h) && !/paid/i.test(h));
      if (freeCol > 0 && freeCol !== col && !tableMod.batch && tableMod.svc === 'standard') {
        const cellOf = (re) => body.find((r) => re.test(r[0]?.text || ''))?.[freeCol]?.text || '';
        const isFree = (x) => /free of charge|\bfree\b|\$\s*0(\.0+)?(?![0-9.])/i.test(x) && !/not available/i.test(x);
        const r = rec(t.heading);
        if (r && isFree(cellOf(/^input/i)) && isFree(cellOf(/^output/i))) {
          const used = cellOf(/used to improve/i);
          r.free_tier = { input: true, output: true, used_to_improve_products: /\byes\b/i.test(used) ? true : /\bno\b/i.test(used) ? false : null, label: header[freeCol] };
        }
      }
      for (const r of body) {
        const d = dimFromLabel(r[0]?.text);
        if (d && r[col]) {
          const cellText = r[col].text;
          const storage = /\$\s*([0-9.]+)\s*\/\s*1,?000,?000\s*tokens?\s*per\s*hour/i.exec(cellText);
          add(t.heading, d, parsePriceCell(storage ? cellText.slice(0, storage.index) : cellText, r[0].text), tableMod, null);
          if (storage && d.dim === 'cache_read') add(t.heading, { dim: 'cache_storage_hour', ttl: null }, [{ usd: perMToPerM(storage[1]), tier: null }], tableMod, null);
        }
        else if (r[col]) meta(t.heading, r[0]?.text || '', r[col].text);
      }
    }
  }
  for (const r of records.values()) {
    for (const a of r.dims) {
      if (a.tier) continue;
      const above = r.dims.find((b) => b.dim === a.dim && b.tier?.gt && !b.ctx_pane && b.mod.batch === a.mod.batch && b.mod.ttl === a.mod.ttl && b.mod.svc === a.mod.svc);
      if (above) a.tier = { basis: 'prompt_tokens', gt: null, lte: above.tier.gt };
    }
    const seenK = new Set();
    r.dims = r.dims.filter((a) => { const k = stableStringify([a.dim, a.tier, a.mod, a.usd]); if (seenK.has(k)) return false; seenK.add(k); return true; });
    if (r.dims.some((a) => a.dim === 'cache_read') && !r.dims.some((a) => a.dim === 'cache_write')) r.write_premium = false;
    r.aliases = [...new Set(r.aliases)];
  }
  const text = textOf(html).replace(/\n/g, ' ');
  paneTier = null;
  // Prices stated only in prose ("Command R 03-2024 pricing is $0.50/1M tokens for input and $1.50/1M tokens for
  // output"; Cohere lists older models this way): used only for models no table on the page priced.
  for (const m of text.matchAll(/([A-Za-z][\w.+\- ]{2,48}?)\s+pricing\s+is\s+\$\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*1M\s+tokens\s+for\s+input\s+and\s+\$\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*1M\s+tokens\s+for\s+output/gi)) {
    // "Command R+" is a different model from "Command R": keep the plus as a word so the ids do not collide.
    const label = m[1].replace(/^(?:and|the|for|while|existing customers:?)\s+/i, '').replace(/\+/g, ' plus ').replace(/\s+/g, ' ').trim();
    const r = rec(label); if (!r || r.dims.length) continue;
    add(label, { dim: 'input', ttl: null }, [{ usd: perMToPerM(m[2]), tier: null }], { batch: false, svc: 'standard' }, null);
    add(label, { dim: 'output', ttl: null }, [{ usd: perMToPerM(m[3]), tier: null }], { batch: false, svc: 'standard' }, null);
    r.prose_price = true;
  }
  // Promotional prices with a published end date ("Promotional Ultrafast pricing for GPT-6.2 Astra and Sol ends
  // February 28, 2027 (Pacific time)"): the matching service-tier atoms carry valid_until and stop pricing after it.
  for (const p of promotionsFrom(text)) for (const id of p.models) {
    const r = records.get(id); if (!r) continue;
    for (const a of r.dims) if (a.mod.svc === p.svc) { a.valid_until = p.valid_until; a.promo_excerpt = p.excerpt; }
    // The rate that applies after the promotion, when the vendor states it as a multiple of Standard
    // ("Starting March 1, Ultrafast costs 6x the Standard rate"): priced from that date, labelled as derived.
    if (p.after_multiplier) for (const a of r.dims.filter((x) => x.mod.svc === 'standard' && !x.mod.batch && ['input', 'output', 'cache_read', 'cache_write'].includes(x.dim) && !x.starts_at)) {
      const usd = mulRate(a.usd, p.after_multiplier); if (usd === null) continue;
      r.dims.push({ dim: a.dim, usd, tier: a.tier, mod: { ...a.mod, svc: p.svc }, starts_at: p.valid_until, derived: 'POST_PROMO_MULTIPLIER', promo_excerpt: p.after_excerpt });
    }
  }
  // Peak / off-peak hours ("Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday"): the kernel
  // prices a request with a timestamp at the off-peak rate outside these hours.
  const peak = peakScheduleFrom(text);
  if (peak) for (const r of records.values()) if (r.dims.some((a) => a.mod.svc === 'off_peak')) r.peak_schedule = peak;
  // Retired names the vendor still accepts and bills as a current model ("The legacy names X and Y are still accepted
  // ... billed at the Flash price").
  for (const l of legacyNamesFrom(text)) {
    const legacyIds = new Set(l.names.map((n) => canonicalId(n, vendor)));
    const target = [...records.values()].filter((r) => r.model_id.includes(l.target) && !legacyIds.has(r.model_id) && r.dims.length).sort((a, b) => a.model_id.length - b.model_id.length)[0];
    if (target) target.legacy_names = [...new Set([...(target.legacy_names || []), ...l.names])];
  }
  // A long-context price boundary stated in prose ("Use Short for up to 272,000 input tokens. Above that, use Long")
  // whose Long rates were not extracted: recorded so prompts above it are TIER_UNVERIFIED, never priced at Short.
  // Models with Long rates for only some service tiers keep the boundary for the others (above it they are unverified).
  if (boundary) {
    for (const r of records.values()) {
      if (!r.dims.some((a) => a.dim === 'input')) continue;
      const longFor = new Set(r.dims.filter((a) => a.ctx_pane).map((a) => `${a.mod.batch}|${a.mod.svc}`));
      if (!r.dims.some((a) => a.tier) || r.dims.some((a) => !a.tier && a.dim === 'input' && !longFor.has(`${a.mod.batch}|${a.mod.svc}`) && longFor.size)) r.tier_thresholds_unpriced = [boundary];
    }
  }
  const vendor_notices = noticesFrom(text, vendor);
  const geo = [...text.matchAll(/inference_geo:?\s*["“]?(\w+)["”]?\s*applies a\s*([0-9.]+)\s*x/gi)].map((g) => ({ geo: g[1].toLowerCase(), mult: g[2], excerpt: text.slice(Math.max(0, g.index - 120), g.index + 160) }));
  return { records: [...records.values()].filter((r) => r.dims.length || r.free_tier), vendor_multipliers: geo, vendor_notices };
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/**
 * Dated pricing announcements on a vendor page ("Starting January 12, 2027, cache writes on all Gemini 4 models cost
 * 1.25x ..."): the effective date and the sentence, verbatim. Shown as announced changes; never applied to prices.
 */
export function noticesFrom(text, vendor) {
  const out = [], seen = new Set();
  const re = /\b(starting|effective|beginning|from|as of)\s+(?:on\s+)?(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),\s*(\d{4})\s*,?\s*((?:[^.]|\.(?=\d)){12,280}\.)/gi;
  for (const m of String(text || '').matchAll(re)) {
    const mon = MONTHS.indexOf(m[2].toLowerCase()); if (mon < 0) continue;
    const sentence = `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2][0].toUpperCase()}${m[2].slice(1).toLowerCase()} ${m[3]}, ${m[4]}, ${m[5].trim()}`.replace(/\s+/g, ' ');
    if (!/(\$|price|pricing|cost|rate|billed|charge|discount|free|\d(\.\d+)?\s*[x×])/i.test(sentence)) continue;
    const effective_date = new Date(Date.UTC(Number(m[4]), mon, Number(m[3]))).toISOString().slice(0, 10);
    const key = `${effective_date}|${sentence}`; if (seen.has(key)) continue; seen.add(key);
    out.push({ vendor, effective_date, text: sentence.slice(0, 300) });
  }
  return out;
}

/** price x multiplier, exact decimal ("0.3" x "6" = "1.8"). */
function mulRate(usd, mult) {
  const a = toScaled(usd, RATE_SCALE), m = toScaled(mult, 6);
  return a === null || m === null ? null : fromScaled((a * m) / 1000000n, RATE_SCALE);
}

/** "Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding ... holidays" */
export function peakScheduleFrom(text) {
  const m = /peak hours are\s+((?:\d{1,2}:\d{2}\s*[-\u2013\u2014to]+\s*\d{1,2}:\d{2}(?:\s*(?:,|and)\s*)?){1,6})\s*UTC\b([^.]{0,160})/i.exec(String(text || ''));
  if (!m) return null;
  const windows = [...m[1].matchAll(/(\d{1,2}:\d{2})\s*[-\u2013\u2014to]+\s*(\d{1,2}:\d{2})/g)].map((w) => [w[1].padStart(5, '0'), w[2].padStart(5, '0')]);
  if (!windows.length) return null;
  const weekdays = /monday\s+(?:through|to|-)\s+friday|weekdays/i.test(m[2]);
  return { tz: 'UTC', days: weekdays ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6], windows, holidays_excluded: /holiday/i.test(m[2]), excerpt: m[0].slice(0, 220) };
}

/** "The legacy names a and b are still accepted ... billed at the Flash price" -> [{ names, target }] */
export function legacyNamesFrom(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/legacy names?\s+(.{3,200}?)\s+(?:are|is)\s+still accepted((?:[^.]|\.(?=\d)){0,300})/gi)) {
    const names = m[1].split(/\s*,\s*|\s+and\s+/).map((x) => x.trim().replace(/[`'"]/g, '')).filter((x) => /^[a-z0-9][a-z0-9.\-]{2,80}$/i.test(x));
    const t = /billed at the\s+([a-z0-9.\- ]{2,40}?)\s+price/i.exec(m[2]);
    if (names.length && t) out.push({ names, target: t[1].trim().toLowerCase().replace(/\s+/g, '-') });
  }
  return out;
}

/** "Promotional <Tier> pricing for <A> and <B> ends <Month D, YYYY> (Pacific time)" -> [{ svc, models, valid_until }]. */
export function promotionsFrom(text, vendor = 'openai') {
  const out = [];
  const re = /promotional\s+([a-z-]+)\s+(?:pricing|rates?)\s+for\s+(.{3,160}?)\s+ends?\s+([a-z]+)\s+(\d{1,2}),\s*(\d{4})(\s*\(pacific[^)]*\))?/gi;
  for (const m of String(text || '').matchAll(re)) {
    const mon = MONTHS.indexOf(m[3].toLowerCase()); if (mon < 0) continue;
    // Ends at the end of that day: midnight Pacific is 08:00 UTC (PST); otherwise midnight UTC.
    const end = new Date(Date.UTC(Number(m[5]), mon, Number(m[4]) + 1, m[6] ? 8 : 0)).toISOString();
    const parts = m[2].split(/\s*,\s*|\s+and\s+/).map((x) => x.trim()).filter(Boolean);
    const family = parts[0].includes(' ') ? parts[0].slice(0, parts[0].lastIndexOf(' ')) : '';
    const models = parts.map((x) => (/\d/.test(x) || !family ? x : `${family} ${x}`)).map((x) => canonicalId(x, vendor)).filter(Boolean);
    // "Starting March 1, Ultrafast costs 6x the Standard rate" right after the promotion: the post-promotion rate.
    const after = /starting\s+[a-z]+\s+\d{1,2}(?:,\s*\d{4})?,?\s+([a-z-]+)\s+costs\s+([0-9]+(?:\.[0-9]+)?)\s*[x\u00d7]\s+the\s+standard\s+rate[^.]{0,80}/i.exec(String(text).slice(m.index + m[0].length, m.index + m[0].length + 400));
    const svc = m[1].toLowerCase();
    out.push({ svc, models, valid_until: end, excerpt: m[0].slice(0, 200),
      ...(after && after[1].toLowerCase() === svc ? { after_multiplier: after[2], after_excerpt: after[0].slice(0, 200) } : {}) });
  }
  return out;
}

/** Minimum cacheable prompt length, from tables or from "N tokens for Model A, Model B and Model C" lists. */
export function parseMinCacheableHtml(vendor, html) {
  const out = new Map();
  const put = (label, value) => { const id = canonicalId(cleanName(label.replace(/^and\s+/i, '')), vendor); if (id?.startsWith(vendor + '/') && !out.has(id)) out.set(id, { model_id: id, value }); };
  for (const t of extractTables(html)) {
    const header = (t.rows[0] || []).map((c) => c.text).join(' ');
  const tokenCellRe = /^\s*([0-9][0-9,]{1,9})\s*tokens?\s*$/i;
  const splitLabels = (line) => {
    let parts = line.split(/,|\band\b/);
    // Anthropic's own naming convention ("Claude <Family> <Version>") is a reliable extra boundary for the
    // rare case where two model names share one line with no comma between them (no vendor else uses this path).
    if (vendor === 'anthropic') parts = parts.flatMap((p) => p.split(/(?=\bClaude\s)/)).filter(Boolean);
    return parts;
  };
    // The table's own header stating "Minimum ... token/length" identifies it directly (this is the shape
    // Anthropic's page actually uses today: a token count per row, with every model that shares it listed
    // in the other cell) -- so detection no longer depends on finding "cach" in a nearby heading/context,
    // which is the fragile link that broke when that heading stopped matching. The original heading/context
    // check is kept as a second path for any table shaped the other way.
    const headerLooksLikeMinimum = /minimum/i.test(header) && /(token|length)/i.test(header);
    const oldHeuristic = /minimum/i.test(`${header} ${t.heading} ${t.context.slice(-300)}`) && /cach/i.test(`${header} ${t.heading} ${t.context.slice(-600)}`);
    if (!headerLooksLikeMinimum && !oldHeuristic) continue;
    for (const r of t.rows.slice(1)) {
      // Whichever cell is exactly "<N> tokens" is the threshold; every other cell in the row is label text,
      // regardless of which column order the page uses. A row with no such cell falls back to the original
      // orientation (label in column 0, a "<N> tokens" phrase anywhere in the remaining columns).
      let labelLines = null, tokenValue = null;
      const exactIdx = r.findIndex((c) => tokenCellRe.test(c.text));
      if (exactIdx !== -1) {
        tokenValue = tokenCellRe.exec(r[exactIdx].text)[1].replace(/,/g, '');
        labelLines = r.filter((_, i) => i !== exactIdx).map((c) => c.text).join('\n').split('\n');
      } else {
        const m = /([0-9][0-9,]{1,9})\s*tokens?/i.exec(r.map((c) => c.text).slice(1).join(' '));
        if (m) { tokenValue = m[1].replace(/,/g, ''); labelLines = (r[0]?.text || '').split('\n'); }
      }
      if (tokenValue === null) continue;
      for (const line of labelLines) for (const label of splitLabels(line)) put(label.trim(), tokenValue);
    }
  }
  const text = decode(html.replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(li|p|div|h\d|tr)>/gi, '\n').replace(TAG, '')).replace(/[ \t]+/g, ' ');
  for (const sec of text.split(/minimum cacheable/i).slice(1, 4)) {
    for (const line of sec.slice(0, 3000).split('\n')) {
      const m = /^\s*([0-9][0-9,]*)\s*tokens?\s+for\s+(.+)$/i.exec(line);
      if (m) for (const label of m[2].split(/,\s*|\s+and\s+/)) put(label.trim(), m[1].replace(/,/g, ''));
    }
  }
  return [...out.values()];
}

// ---------- fetch with snapshot hashing ----------
async function fetchText(fetchImpl, url, headers = {}, timeoutMs = 30000) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 EtukiLedgerCollector/1 (+https://www.etuki.com/methodology)', accept: 'text/html,application/json;q=0.9,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9', ...headers }, signal: ctl.signal, redirect: 'follow' });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, url: r.url || url };
  } finally { clearTimeout(timer); }
}

// ---------- vendor docs published as Markdown ----------
const money = (s) => { const m = /\$\s*([0-9]+(?:\.[0-9]+)?)/.exec(String(s || '')); return m ? perMToPerM(m[1]) : null; };
const pdim = (label) => {
  const l = String(label || '').toLowerCase()
    .replace(/缓存命中|缓存读取/g, 'cache hit').replace(/缓存写入|缓存创建/g, 'cache write').replace(/^输入|^提示/g, 'input').replace(/^输出|^补全/g, 'output');
  if (/cache[d]?\s*(input|hit|read)|cached input|cache hit/.test(l)) return { dim: 'cache_read' };
  if (/cache\s*(write|creation|storage)/.test(l)) return { dim: 'cache_write' };
  if (/^\s*input|prompt/.test(l)) return { dim: 'input' };
  if (/^\s*output|completion/.test(l)) return { dim: 'output' };
  return null;
};
const mdRec = (vendor, name, ids) => {
  const primary = ids[0] || name; const id = canonicalId(primary, vendor);
  if (!id || !id.startsWith(vendor + '/')) return null;
  return { raw_id: primary, vendor, model_id: id, name, channel: `vendor:${vendor}`, dims: [], aliases: ids.slice(1, 8) };
};
/** Per-model Markdown pages: "# Name", "**API model IDs:** `a`, `b`", "**Context window:** 1M", "## Pricing" table with USD per M tokens. */
export function parseMarkdownModelPages(vendor, pages) {
  const out = [];
  for (const t of pages) {
    const name = (/^#\s+(.+)$/m.exec(t) || [])[1]?.trim(); if (!name) continue;
    const ids = [...((/API model IDs:\*\*\s*([^\n]+)/i.exec(t) || [])[1] || '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const r = mdRec(vendor, name, ids); if (!r) continue;
    const ctx = (/Context window:\*\*\s*([0-9.]+)\s*([KMB])?/i.exec(t)); if (ctx) r.context_window = String(Math.round(Number(ctx[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[String(ctx[2] || '').toUpperCase()] || 1)));
    const rel = (/Released:\*\*\s*(\d{4}-\d{2}-\d{2})/.exec(t)); if (rel) r.release_date = rel[1];
    const sec = t.split(/^##\s+Pricing\s*$/m)[1]; if (!sec) continue;
    for (const line of sec.split(/^##\s/m)[0].split('\n')) {
      const cells = line.split('|').map((c) => c.trim()).filter(Boolean); if (cells.length < 3) continue;
      const unit = cells[cells.length - 1].toLowerCase(); if (!/m\s*tokens?|mtok|1m/.test(unit)) continue;
      const d = pdim(cells[0]); const usd = money(cells[1]); if (!d || usd === null) continue;
      r.dims.push({ dim: d.dim, usd, tier: null, mod: { batch: false, geo: 'global', ttl: null, svc: 'standard' } });
    }
    if (r.dims.length) out.push(r);
  }
  return out;
}
/** Visible text of an HTML page, one block per line, plus text inside inline JSON/JS strings (SSR payloads). */
export function htmlToLines(html) {
  const s = String(html || '');
  if (!/<(html|body|div|script)[\s>]/i.test(s)) return s;
  const scripts = [...s.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
  const fromJs = scripts.replace(/\\u0024/gi, '$').replace(/\\n/g, '\n').replace(/\\\//g, '/').replace(/[{}\[\]",:]+/g, '\n');
  const visible = s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?(div|p|li|h[1-6]|br|section|article|span|dt|dd|tr|td|th)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#36;|&dollar;/g, '$');
  return `${visible}\n${fromJs}`;
}
/** Card lists: a model heading followed by "- Input$2.00 / MTok", "- Cache Hit$0.20 / MTok"… */
export function parseCardList(vendor, text) {
  const out = []; let cur = null;
  // Rendered pages put the label and the price on separate lines ("输入" / "$2.00 / MTok"): join them first.
  const lines = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\$\s*[0-9.]+\s*\/\s*(MTok|M tokens|1M)/i.test(lines[i + 1] || '') && pdim(lines[i]) && lines[i].length <= 24) { joined.push(`- ${lines[i]}${lines[i + 1]}`); i++; }
    else joined.push(lines[i]);
  }
  for (const raw of joined) {
    const line = raw.trim(); if (!line) continue;
    const price = /^[-*]\s*([A-Za-z\u4e00-\u9fff ]+?)\s*\$\s*([0-9.]+)\s*\/\s*(MTok|M tokens|1M)/i.exec(line);
    if (price && cur) { const d = pdim(price[1]); const usd = perMToPerM(price[2]); if (d && usd !== null) cur.dims.push({ dim: d.dim, usd, tier: null, mod: { batch: false, geo: 'global', ttl: d.dim === 'cache_write' ? '5m' : null, svc: 'standard' } }); continue; }
    if (/^[-*#]/.test(line) || line.length > 60 || /\$/.test(line)) continue;
    if (/^[A-Z][A-Za-z0-9.\- ]{1,40}$/.test(line)) { if (cur?.dims.length) out.push(cur); cur = mdRec(vendor, line, [line]); }
  }
  if (cur?.dims.length) out.push(cur);
  return out;
}

export async function collectSource(spec, { fetchImpl = fetch, env = {}, now = () => new Date().toISOString() } = {}) {
  const retrieved_at = now();
  const base = { source: spec.id, kind: spec.kind, url: spec.url, retrieved_at, ok: false, records: [] };
  try {
    if (spec.env && !env[spec.env]) return { ...base, error: 'NOT_CONFIGURED' };
    let headers = {}, url = spec.url;
    if (spec.auth === 'bearer') headers.authorization = `Bearer ${env[spec.env]}`;
    if (spec.auth === 'anthropic') { headers['x-api-key'] = env[spec.env]; headers['anthropic-version'] = '2023-06-01'; }
    if (spec.auth === 'query') url += (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(env[spec.env]);
    if (spec.id === 'artificialanalysis') headers['x-api-key'] = env[spec.env];
    let res = await fetchText(fetchImpl, url, headers);
    if (!res.ok) return { ...base, error: `HTTP_${res.status}` };
    let records = [], extra = {}, vendorNotices = [], longProbe = null;
    if (spec.kind === 'vendor_page' && spec.crawl === 'llms_index') {
      // Index of per-model Markdown pages; each page carries its own price table. Fetched sequentially, capped.
      const links = [...new Set([...res.text.matchAll(/\]\((\/llms\/models\/[a-z0-9.-]+\/llms\.txt)\)/g)].map((m) => m[1]))].slice(0, 120);
      const origin = new URL(url).origin; const pages = [];
      for (const l of links) { const p = await fetchText(fetchImpl, origin + l, headers, 15000).catch(() => null); if (p?.ok) pages.push(p.text); }
      const all = pages.join('\n\n');
      records = parseMarkdownModelPages(spec.vendor, pages);
      res = { ...res, text: all || res.text };
      extra.pages_fetched = pages.length;
      const sha256 = await sha256Hex(res.text);
      const extract_sha256 = await sha256Hex(stableStringify({ records: records.map((r) => [r.model_id, r.channel, r.dims]) }));
      const ok = records.length > 0;
      return { ...base, ok, error: ok ? null : `NO_RECORDS_EXTRACTED (${pages.length} model pages)`, final_url: url, bytes: res.text.length, sha256, extract_sha256, records, ...extra };
    }
    if (spec.kind === 'vendor_page' && spec.format === 'card_list') {
      records = parseCardList(spec.vendor, htmlToLines(res.text));
      const sha256 = await sha256Hex(res.text);
      const extract_sha256 = await sha256Hex(stableStringify({ records: records.map((r) => [r.model_id, r.channel, r.dims]) }));
      const ok = records.length > 0;
      return { ...base, ok, error: ok ? null : `NO_RECORDS_EXTRACTED (${res.text.length} bytes, card list)`, final_url: res.url || url, bytes: res.text.length, sha256, extract_sha256, records };
    }
    if (spec.kind === 'vendor_page') {
      const parse = (html) => (spec.page === 'min_cacheable' ? { records: [], min: parseMinCacheableHtml(spec.vendor, html) } : parseVendorPricingHtml(spec.vendor, html));
      const asHtml = (text, url) => (/\.md(\.txt)?(\?|$)/.test(url) || /^\s*(---|#|>)/.test(text.slice(0, 200)) || /\{%\s*table/.test(text) ? markdownToHtml(text) : text);
      let parsed = parse(asHtml(res.text, res.url || url));
      const empty = (p) => !(p.records?.length || p.min?.length);
      if (empty(parsed) && !/\.md(\?|$)/.test(url)) {
        // Docs platforms (Mintlify, Fern, Docusaurus plugins, …) publish each page as Markdown at <url>.md.
        const mdUrl = url.split('#')[0].replace(/\?.*$/, '').replace(/\/$/, '') + '.md';
        const md = await fetchText(fetchImpl, mdUrl, headers).catch(() => null);
        if (md?.ok && md.text.length > 200) { const p2 = parse(markdownToHtml(md.text)); if (!empty(p2)) { parsed = p2; res = { ...md, text: md.text }; extra.markdown_fallback = mdUrl; } }
      }
      // The page states a long-context boundary but its Long rates are not in the HTML (client-side toggle): the
      // Markdown export of the same page usually carries every pane.
      const longGap = (p) => (p.records || []).some((r) => r.tier_thresholds_unpriced?.length);
      const longCount = (p) => (p.records || []).reduce((n, r) => n + r.dims.filter((a) => a.ctx_pane).length, 0);
      if (!empty(parsed) && longGap(parsed) && !/\.md(\?|$)/.test(url)) {
        const mdUrl = url.split('#')[0].replace(/\?.*$/, '').replace(/\/$/, '') + '.md';
        const md = await fetchText(fetchImpl, mdUrl, headers).catch(() => null);
        const p2 = md?.ok && md.text.length > 200 ? parse(markdownToHtml(md.text)) : null;
        if (p2 && longCount(p2) > 0 && (p2.records?.length || 0) >= (parsed.records?.length || 0) * 0.8) { parsed = p2; res = { ...md, text: md.text }; extra.markdown_fallback = mdUrl; extra.markdown_reason = 'LONG_CONTEXT_RATES'; }
        else longProbe = { markdown: md?.ok ? (p2 ? 'NO_LONG_PANES' : 'TOO_SHORT') : `HTTP_${md?.status ?? 'ERR'}`,
          markers: [...new Set([...res.text.matchAll(/(?:data-[a-z-]+|aria-[a-z-]+|value|id|role)="[^"]{0,60}\b(?:short|long)\b[^"]{0,30}"/gi)].map((m) => m[0]))].slice(0, 12),
          long_labels: (res.text.match(/>\s*Long(?:\s+context)?\s*</gi) || []).length };
      }
      records = parsed.records || []; extra.min_cacheable = parsed.min || []; extra.vendor_multipliers = parsed.vendor_multipliers || [];
      vendorNotices = parsed.vendor_notices || []; // kept out of extract_sha256 so the dual-node comparison is unchanged
      if (empty(parsed)) extra.diagnostic = { bytes: res.text.length, title: (/<title[^>]*>([^<]{0,120})/i.exec(res.text) || [])[1] || null, tables: (res.text.match(/<table/gi) || []).length };
    } else {
      const json = JSON.parse(res.text);
      if (spec.id === 'artificialanalysis') {
        // The free-shape endpoint is paginated (page_size ~200); walk pagination.has_more to get every model.
        const pages = [json];
        let guard = 0;
        while (pages[pages.length - 1]?.pagination?.has_more && guard < 50) {
          guard++;
          const next = (pages[pages.length - 1].pagination.page || guard) + 1;
          const pageUrl = url + (url.includes('?') ? '&' : '?') + 'page=' + next;
          const pageRes = await fetchText(fetchImpl, pageUrl, headers).catch(() => null);
          if (!pageRes?.ok) break;
          try { pages.push(JSON.parse(pageRes.text)); } catch { break; }
        }
        records = parseArtificialAnalysis({ data: pages.flatMap((p) => p?.data || []) });
        extra.pages_fetched = pages.length;
      } else {
        records = spec.id === 'openrouter' ? parseOpenRouter(json) : spec.id === 'litellm' ? parseLiteLLM(json) : spec.id === 'models.dev' ? parseModelsDev(json)
          : spec.id === 'helicone' ? parseHelicone(json) : spec.id === 'azure-retail' ? parseAzureRetailPrices(json) : spec.id === 'aws-bedrock' ? parseAwsBedrockPriceList(json)
          : spec.kind === 'vendor_api' ? parseVendorModelList(spec.vendor, json) : [];
      }
    }
    const sha256 = await sha256Hex(res.text);
    const extract_sha256 = await sha256Hex(stableStringify({ records: records.map((r) => [r.model_id, r.channel, r.dims]), extra }));
    const ok = records.length > 0 || (extra.min_cacheable?.length > 0);
    return { ...base, vendor_notices: vendorNotices, ...(longProbe ? { long_context_probe: longProbe } : {}), ok, error: ok ? null : `NO_RECORDS_EXTRACTED${extra.diagnostic ? ` (${extra.diagnostic.bytes} bytes, ${extra.diagnostic.tables} tables, title: ${extra.diagnostic.title})` : ''}`, final_url: res.url, bytes: res.text.length, sha256, extract_sha256, records, ...extra };
  } catch (e) {
    return { ...base, error: String(e?.name === 'AbortError' ? 'TIMEOUT' : e?.message || e).slice(0, 200) };
  }
}

export function allSourceSpecs() {
  return [
    ...VENDOR_PAGES.map((p) => ({ id: `vendor:${p.vendor}:${p.kind}:${new URL(p.url).host}`, kind: 'vendor_page', vendor: p.vendor, page: p.kind, url: p.url, crawl: p.crawl, format: p.format })),
    ...VENDOR_MODEL_APIS.map((a) => ({ id: `vendor-api:${a.vendor}`, kind: 'vendor_api', vendor: a.vendor, url: a.url, auth: a.auth, env: a.env })),
    ...AUX_SOURCES,
    // First-pass, not yet validated against a live response in this environment -- see CLOUD_API_SOURCES above.
    ...(process.env.LEDGER_ENABLE_CLOUD_APIS === '1' ? CLOUD_API_SOURCES : []),
  ];
}
