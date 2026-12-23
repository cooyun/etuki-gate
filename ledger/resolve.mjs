// Model identity resolution for every LLM id format we have seen in bills, SDKs, gateways and clouds.
// Pure ESM. Nothing here lists models or prices: the catalog comes from the collected ledger.

// Vendor aliases are naming conventions used by data sources (not model data).
const VENDOR_ALIASES = {
  anthropic: ['anthropic', 'claude'], openai: ['openai', 'azure_openai', 'text-completion-openai', 'chatgpt'],
  google: ['google', 'gemini', 'vertex_ai', 'vertex', 'google-vertex', 'google-ai-studio', 'palm'],
  deepseek: ['deepseek'], mistral: ['mistral', 'mistralai', 'codestral'], xai: ['xai', 'x-ai', 'grok'],
  meta: ['meta', 'meta-llama', 'llama'], alibaba: ['alibaba', 'qwen', 'dashscope', 'aliyun', 'bailian'],
  moonshot: ['moonshot', 'moonshotai', 'kimi'], zhipu: ['zhipu', 'zhipuai', 'z-ai', 'zai', 'glm', 'bigmodel'],
  cohere: ['cohere', 'cohere_chat'], amazon: ['amazon', 'nova', 'titan'], microsoft: ['microsoft', 'phi'],
  nvidia: ['nvidia', 'nim'], minimax: ['minimax'], baidu: ['baidu', 'ernie', 'qianfan'], tencent: ['tencent', 'hunyuan'],
  bytedance: ['bytedance', 'doubao', 'volcengine', 'seed'], ai21: ['ai21', 'jamba'], perplexity: ['perplexity', 'sonar'],
  stepfun: ['stepfun', 'step'], '01ai': ['01-ai', '01ai', 'yi'], inflection: ['inflection'], reka: ['reka'],
  upstage: ['upstage', 'solar'], ibm: ['ibm', 'granite'], liquid: ['liquid', 'lfm'], xiaomi: ['xiaomi', 'mimo'],
};
const VENDOR_OF = new Map();
for (const [v, list] of Object.entries(VENDOR_ALIASES)) for (const a of list) VENDOR_OF.set(a, v);

/** Map a source provider label to a canonical vendor id, or a slug of the label when unknown. */
export function canonicalVendor(label) {
  const k = String(label || '').toLowerCase().trim().replace(/[\s_]+/g, '-');
  if (!k) return null;
  if (VENDOR_OF.has(k)) return VENDOR_OF.get(k);
  const head = k.split(/[-/.:@]/)[0];
  if (VENDOR_OF.has(head)) return VENDOR_OF.get(head);
  return k.replace(/[^a-z0-9-]/g, '') || null;
}

/** Infer a vendor from a bare model name (e.g. "claude-haiku-4-5" -> anthropic). */
export function vendorFromModelName(name) {
  const k = String(name || '').toLowerCase();
  const tests = [
    [/^(claude|anthropic)/, 'anthropic'], [/^(gpt|o\d|chatgpt|text-embedding|dall-e|whisper|tts|davinci|babbage|codex|sora)/, 'openai'],
    [/^(gemini|gemma|palm|imagen|veo)/, 'google'], [/^deepseek/, 'deepseek'], [/^(mistral|mixtral|codestral|ministral|pixtral|magistral|devstral|voxtral)/, 'mistral'],
    [/^grok/, 'xai'], [/^(llama|meta-llama)/, 'meta'], [/^(qwen|qwq|qvq)/, 'alibaba'], [/^(kimi|moonshot)/, 'moonshot'],
    [/^(glm|chatglm|cogview)/, 'zhipu'], [/^(command|c4ai|aya|embed-)/, 'cohere'], [/^(nova|titan)/, 'amazon'], [/^phi/, 'microsoft'],
    [/^(nemotron)/, 'nvidia'], [/^(minimax|abab)/, 'minimax'], [/^ernie/, 'baidu'], [/^hunyuan/, 'tencent'], [/^(doubao|seed)/, 'bytedance'],
    [/^jamba/, 'ai21'], [/^sonar/, 'perplexity'], [/^solar/, 'upstage'], [/^granite/, 'ibm'], [/^lfm/, 'liquid'], [/^mimo/, 'xiaomi'],
  ];
  for (const [re, v] of tests) if (re.test(k)) return v;
  return null;
}

// A cloud region used as a path prefix is not a vendor.
const REGION_SEG = /^(?:us-gov|us|eu|ap|ca|sa|me|af)-(?:[a-z]+-)?\d$/i;
// Inference hosts and gateways that publish other vendors' models under their own namespace (e.g.
// "fireworks/glm-5-2" is Zhipu's GLM, not a vendor called "fireworks"; "accounts/fireworks/models/..."
// is Fireworks' own id path convention, "accounts" itself never a vendor either way). Declared here
// (ahead of classifyChannel, which also uses it) so canonicalId can skip straight past a reseller
// segment to the real vendor instead of mistaking the reseller name itself for one -- that mistake,
// just for the literal "accounts", is what put 340 models under a fake "accounts" vendor.
export const RESELLER_NAMESPACES_LIST = ['venice', 'digitalocean', 'nano-gpt', 'aihubmix', 'aimlapi', 'bothub', 'chutes', 'coralbricks', 'deepinfra', 'together',
  'fireworks', 'accounts', 'groq', 'cerebras', 'novita', 'hyperbolic', 'lambda', 'nebius', 'sambanova', 'baseten', 'replicate', 'cloudflare', 'vercel', 'perplexity',
  'github', 'gitlab', 'databricks', 'snowflake', 'abacus', 'poe', 'requesty', 'kilo', 'cline-pass', 'claudinio', 'ambient', 'aki-io', 'amd-tokenlab', 'bee', 'boundless'];
export const RESELLER_NAMESPACES = new Set(RESELLER_NAMESPACES_LIST);
// A data source can write the SAME reseller as "fireworks", "fireworks-ai", "fireworks_ai" or
// "fireworks.ai" (hyphen, underscore or dot all seen in the wild -- a fourth spelling, the dotted
// one, is what slipped through the hyphen/underscore-only alias map the first time this was fixed).
// Stripping the separator alone still leaves "fireworks" split from "fireworksai": the bare name
// and the "-ai"-suffixed one differ by the literal letters "ai", not by a separator, so each list
// entry is indexed under BOTH its stripped form and that form with a trailing "ai" -- whichever a
// source actually wrote, it resolves to the same bare canonical name.
const stripSep = (s) => String(s || '').toLowerCase().replace(/[-_.\s]+/g, '');
const RESELLER_STRIPPED = new Map(RESELLER_NAMESPACES_LIST.flatMap((n) => {
  const s = stripSep(n);
  return s.endsWith('ai') ? [[s, n]] : [[s, n], [s + 'ai', n]];
}));
/** Two model names glued into one label ("Claude Opus 5.6 and Claude Opus 5.5"). */
export function isCompoundLabel(label) {
  const parts = String(label || '').split(/\s+(?:and|&|or|vs\.?)\s+|\s*[,、]\s*/i).filter(Boolean);
  return parts.length > 1 && parts.filter((p) => /\d/.test(p)).length > 1;
}

const DATE_SUFFIX = /(?:[-@_](?:20\d{2}-?\d{2}-?\d{2}|\d{4})|-v\d+(?::\d+)?|:\d+)$/; // -20250929, @20250929, -2502, -v1:0, :0
const TRAILERS = /(?:-(?:latest|preview|exp|experimental|instruct|chat|online|free|beta))+$/;

/** Canonical slug for comparing names: lowercase, "." and "_" -> "-", vendor prefixes and dates removed. */
export function modelSlug(raw, { keepDate = false, keepTrailers = true } = {}) {
  let s = String(raw || '').toLowerCase().trim();
  s = s.replace(/@default$/, '').replace(/^us-gov\.(?=[a-z])/, '');
  s = s.replace(/^~/, '').replace(/^models\//, '').replace(/^(?:us|eu|apac|global|jp|au)\.(?=[a-z])/, '');
  s = s.split(':batch')[0].split(':free')[0].split(':thinking')[0];
  if (s.includes('/')) s = s.split('/').pop().replace(/^(?:us|eu|apac|global|jp|au|ca)\.(?=[a-z])/, '');
  // Bedrock style "anthropic.claude-…": strip a vendor label before the first dot.
  const dot = s.indexOf('.');
  if (dot > 0 && VENDOR_OF.has(s.slice(0, dot))) s = s.slice(dot + 1);
  s = s.replace(/[._\s]+/g, '-').replace(/[^a-z0-9-@:]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!keepDate) { let prev; do { prev = s; s = s.replace(DATE_SUFFIX, ''); } while (s !== prev); }
  if (!keepTrailers) s = s.replace(TRAILERS, '');
  return s.replace(/[@:]/g, '-').replace(/-+$/, '');
}

/** Canonical model id "<vendor>/<slug>". */
export function canonicalId(raw, vendorHint) {
  const text = String(raw || '').trim();
  let vendor = null;
  if (text.includes('/')) {
    const seg = text.split('/')[text.startsWith('models/') ? 1 : 0];
    // A reseller/host namespace segment ("fireworks/glm-5-2", "fireworks.ai/glm-5-2",
    // "accounts/fireworks/models/...") is never a vendor, whatever separator it's spelled with --
    // leave vendor unset so the checks below (dot-prefix, then vendorFromModelName on the real
    // slug) get a chance to find the actual maker.
    if (!REGION_SEG.test(seg) && !RESELLER_STRIPPED.has(stripSep(seg))) vendor = canonicalVendor(seg);
  }
  if (!vendor) { const dot = text.toLowerCase().replace(/^(?:us|eu|apac|global)\./, '').split('.')[0]; if (VENDOR_OF.has(dot)) vendor = VENDOR_OF.get(dot); }
  if (!vendor || vendor === 'openrouter') vendor = vendorFromModelName(modelSlug(text)) || canonicalVendor(vendorHint) || vendor;
  const slug = modelSlug(text);
  return vendor && slug ? `${vendor}/${slug}` : slug || null;
}

/** Detect request modifiers encoded in an id: batch, free tier, region prefix. */
export function idModifiers(raw) {
  const t = String(raw || '').toLowerCase();
  const geo = /^(us|eu|apac|jp|au)\./.exec(t)?.[1] || null;
  return { batch: /:batch\b|-batch\b/.test(t), free: /:free\b/.test(t), geo };
}

function tokens(s) { return modelSlug(s, { keepDate: true }).split('-').filter(Boolean); }
const coreSet = (s) => new Set(modelSlug(s, { keepTrailers: false }).split('-').filter(Boolean));
/** Same model words, ignoring order, punctuation, dates and release trailers. */
export function sameCore(a, b) { const x = coreSet(a), y = coreSet(b); if (x.size !== y.size) return false; for (const t of x) if (!y.has(t)) return false; return true; }

/** Similarity 0..1 between a query and a candidate (token overlap with ordered-version bonus). */
export function similarity(query, candidate) {
  const a = tokens(query), b = tokens(candidate);
  if (!a.length || !b.length) return 0;
  const A = a.join('-'), B = b.join('-');
  if (A === B) return 1;
  const setB = new Set(b);
  let hit = 0; for (const t of a) if (setB.has(t)) hit++;
  const ver = (xs) => xs.filter((t) => /^\d{1,3}[a-z]?$/.test(t)).join('.'); // version tokens only, dates ignored
  const numsA = ver(a), numsB = ver(b);
  const versionOk = !numsA || numsA === numsB ? 0.15 : -0.35; // never merge 4.5 with 4.6
  const prefix = B.startsWith(A) || A.startsWith(B) ? 0.1 : 0;
  return Math.max(0, Math.min(0.99, (2 * hit) / (a.length + b.length) + versionOk + prefix - 0.15));
}

/**
 * Resolve any user-supplied id against an index of entries {id, aliases[], name}.
 * Returns {match, confidence, candidates}. Exact canonical or alias hits are confidence 1.
 */
export function resolveModel(query, index, { limit = 5 } = {}) {
  const q = String(query || '').trim();
  if (!q || !Array.isArray(index) || !index.length) return { match: null, confidence: 0, candidates: [] };
  const cid = canonicalId(q);
  const qSlug = modelSlug(q);
  const qSlugDated = modelSlug(q, { keepDate: true });
  for (const e of index) {
    if (e.id === q || e.id === cid) return { match: e, confidence: 1, candidates: [e] };
  }
  for (const e of index) {
    const al = e.aliases || [];
    if (al.includes(q) || al.includes(q.toLowerCase())) return { match: e, confidence: 1, candidates: [e] };
  }
  const exactSlug = index.filter((e) => modelSlug(e.id) === qSlug || (e.aliases || []).some((a) => modelSlug(a) === qSlug));
  if (exactSlug.length === 1) return { match: exactSlug[0], confidence: 0.97, candidates: exactSlug };
  if (exactSlug.length > 1) {
    const sameVendor = cid ? exactSlug.filter((e) => e.id.split('/')[0] === cid.split('/')[0]) : [];
    if (sameVendor.length === 1) return { match: sameVendor[0], confidence: 0.95, candidates: exactSlug };
  }
  // A fuzzy hit may differ only in punctuation, word order, dates or trailers such as "-latest". A different variant
  // word ("mini", "codex", "pro"…) is a different model with a different price, so it can never be a confident match.
  const sim = (c) => { const v = similarity(qSlugDated, c); return sameCore(qSlugDated, c) ? v : Math.min(v, 0.79); };
  const scored = index.map((e) => ({ e, s: Math.max(sim(e.id), sim(e.name || ''), ...(e.aliases || []).slice(0, 12).map(sim)) }))
    .filter((x) => x.s > 0.35).sort((x, y) => y.s - x.s || x.e.id.localeCompare(y.e.id)).slice(0, limit);
  const top = scored[0];
  const clear = top && top.s >= 0.8 && (!scored[1] || top.s - scored[1].s >= 0.08);
  return { match: clear ? top.e : null, confidence: top ? Number(top.s.toFixed(3)) : 0, candidates: scored.map((x) => ({ ...x.e, score: Number(x.s.toFixed(3)) })) };
}

/** Classify a channel label so reseller and dataset sources are never shown as "direct". */
export function classifyChannel(provider, vendor) {
  const p = canonicalVendor(provider) || String(provider || '').toLowerCase();
  const raw = String(provider || '').toLowerCase();
  if (/bedrock/.test(raw)) return 'cloud:aws-bedrock';
  if (/azure/.test(raw)) return 'cloud:azure';
  if (/vertex/.test(raw)) return 'cloud:gcp-vertex';
  if (/openrouter/.test(raw)) return 'router:openrouter';
  // Any spelling of the same reseller ("fireworks", "fireworks-ai", "fireworks_ai", "fireworks.ai")
  // canonicalizes to ONE host:<name> channel key, via RESELLER_STRIPPED, instead of silently
  // splitting into channels that never get compared against each other for the same model.
  const canonicalReseller = RESELLER_STRIPPED.get(stripSep(p)) || RESELLER_STRIPPED.get(stripSep(raw));
  if (canonicalReseller) return `host:${canonicalReseller}`;
  if (p && vendor && p === vendor) return `vendor:${vendor}`;
  if (/^(gemini|google-ai-studio|google)$/.test(raw) && vendor === 'google') return 'vendor:google';
  return `host:${raw.replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'unknown'}`;
}
