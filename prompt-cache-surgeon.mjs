// Deterministic, zero-simulation Prompt-Cache Payload Surgeon.
// Supports single-payload static audit, multi-turn prefix byte-diff (`turns[]`),
// zero-egress redacted hash mode (`redacted_prefix_hashes[]`), and custom enterprise `rates_override`.

const ISO_TS_RE = /\b20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const EPOCH_RE = /\b(?:timestamp|unix_time|current_time|epoch|now_ms|now_sec)\s*[:=]\s*["']?1[6-9]\d{8,11}["']?/gi;
const REQ_ID_RE = /\b(?:request_id|trace_id|correlation_id|session_id|nonce)\s*[:=]\s*["']?[A-Za-z0-9_\-]{8,64}["']?/gi;

function canonicalSortDeep(val) {
  if (Array.isArray(val)) return val.map(canonicalSortDeep);
  if (val !== null && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) out[k] = canonicalSortDeep(val[k]);
    return out;
  }
  return val;
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return [{ text: content, hasCacheControl: false, subPath: '' }];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  content.forEach((b, idx) => {
    if (!b || typeof b !== 'object') return;
    const text = typeof b.text === 'string' ? b.text : (typeof b.content === 'string' ? b.content : '');
    blocks.push({
      text,
      hasCacheControl: Boolean(b.cache_control && typeof b.cache_control === 'object'),
      subPath: `[${idx}]`
    });
  });
  return blocks;
}

function scanVolatileMatches(text) {
  const hits = [];
  const run = (re, kind) => {
    re.lastIndex = 0;
    let m;
    let count = 0;
    while ((m = re.exec(text)) !== null && count < 3) {
      hits.push({ kind, excerpt: m[0].slice(0, 64) });
      count++;
    }
  };
  run(ISO_TS_RE, 'ISO_TIMESTAMP_IN_PREFIX');
  run(UUID_RE, 'UUID_IN_PREFIX');
  run(EPOCH_RE, 'EPOCH_TIMESTAMP_IN_PREFIX');
  run(REQ_ID_RE, 'VOLATILE_REQUEST_OR_SESSION_ID_IN_PREFIX');
  return hits;
}

function toolSortKey(tool) {
  if (!tool || typeof tool !== 'object') return '';
  if (typeof tool.name === 'string') return tool.name;
  if (tool.function && typeof tool.function.name === 'string') return tool.function.name;
  return '';
}

export const promptCacheSurgeonTool = {
  name: 'audit_prompt_cache_payload',
  description: 'WHEN TO USE: Performs 100% deterministic static analysis on an OpenAI/Anthropic/DeepSeek request payload, multi-turn sequence (`turns[]`), or zero-egress pre-hashed prefix list (`redacted_prefix_hashes[]`) to detect prompt-cache prefix breakers and output byte-stabilized canonical `tools[]` plus enterprise `rates_override` waste math. For strict privacy, run locally via stdio MCP or pass `redacted_prefix_hashes[]` so zero prompt text leaves your machine.',
  annotations: {
    title: 'Audit & Patch Prompt-Cache Payloads (Single, Multi-Turn, or Redacted Hash)',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      provider: {
        type: 'string',
        enum: ['auto', 'anthropic', 'openai', 'deepseek', 'google'],
        default: 'auto',
        description: 'Target provider wire protocol (auto-detected if omitted).'
      },
      system: { type: 'array', description: 'Optional structured system content blocks array inspected for dynamic prefixes and cache_control placement.' },
      system_text: { type: 'string', description: 'Optional plain-text system prompt inspected for dynamic timestamps, UUIDs, and cache invalidators.' },
      messages: { type: 'array', description: 'Optional chat messages array inspected for prefix stability and cache_control placement.' },
      tools: { type: 'array', description: 'Optional tool/function schema definitions array checked for deterministic canonical byte ordering.' },
      turns: { type: 'array', description: 'Optional multi-turn sequence [{system, tools}] to detect turn-over-turn byte drift in static prefixes.' },
      redacted_prefix_hashes: { type: 'array', description: 'Zero-egress privacy mode: array of client-side SHA-256/FNV hashes of consecutive turns static prefixes (no raw prompt text transmitted).' },
      rates_override: { type: 'object', description: 'Optional enterprise contract rates {input_usd_1m, cache_read_usd_1m, prefix_tokens, monthly_requests} for deterministic waste calculation.' }
    }
  }
};

export function auditPromptCachePayload(input = {}) {
  const providerRaw = String(input.provider || 'auto').toLowerCase();
  const system = input.system !== undefined ? input.system : input.system_text;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const tools = Array.isArray(input.tools) ? input.tools : [];
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const redactedHashes = Array.isArray(input.redacted_prefix_hashes) ? input.redacted_prefix_hashes : [];
  const ratesOverride = input.rates_override && typeof input.rates_override === 'object' ? input.rates_override : null;

  if (system === undefined && messages.length === 0 && tools.length === 0 && turns.length === 0 && redactedHashes.length === 0) {
    return {
      cache_ready: false,
      status: 'INVALID_PAYLOAD',
      simulation: false,
      ci_exit_code: 1,
      error: 'Provide at least one real field: system, system_text, messages[], tools[], turns[], or redacted_prefix_hashes[].'
    };
  }

  const findings = [];
  let totalCacheBreakpoints = 0;
  let totalStaticPrefixChars = 0;
  let detectedAnthropicWire = providerRaw === 'anthropic';

  // 0. Zero-egress redacted hash verification mode
  let multiTurnDriftPairs = 0;
  if (redactedHashes.length >= 2) {
    for (let i = 1; i < redactedHashes.length; i++) {
      if (String(redactedHashes[i]) !== String(redactedHashes[i - 1])) {
        multiTurnDriftPairs++;
        findings.push({
          code: 'REDACTED_PREFIX_HASH_DRIFT',
          severity: 'CRITICAL',
          location: `redacted_prefix_hashes[${i - 1}->${i}]`,
          evidence: `Prefix hash changed from ${String(redactedHashes[i - 1]).slice(0, 16)} to ${String(redactedHashes[i]).slice(0, 16)} between consecutive turns.`,
          fix: 'Inspect local system prompt and tool schema serialization between these two turns; prefix bytes mutated and invalidated the cache.'
        });
      }
    }
  }

  // 0b. Multi-turn raw prefix byte-diff mode
  if (turns.length >= 2) {
    let prevFp = null;
    turns.forEach((t, idx) => {
      const fp = fnv1aHex(JSON.stringify({ system: t?.system ?? t?.system_text ?? null, tools: t?.tools ?? null }));
      if (prevFp !== null && fp !== prevFp) {
        multiTurnDriftPairs++;
        findings.push({
          code: 'MULTI_TURN_STATIC_PREFIX_DRIFT',
          severity: 'CRITICAL',
          location: `turns[${idx - 1}->${idx}]`,
          evidence: `Static prefix fingerprint mutated from ${prevFp} to ${fp}.`,
          fix: 'Keep system instructions and canonicalized tools[] byte-identical across all turns in a session.'
        });
      }
      prevFp = fp;
    });
  }

  // 1. Inspect top-level `system`
  const systemBlocks = extractTextFromContent(system);
  let sawVolatileInSystem = false;
  for (const blk of systemBlocks) {
    totalStaticPrefixChars += blk.text.length;
    if (blk.hasCacheControl) {
      totalCacheBreakpoints++;
      detectedAnthropicWire = true;
    }
    for (const h of scanVolatileMatches(blk.text)) {
      sawVolatileInSystem = true;
      findings.push({
        code: h.kind,
        severity: 'HIGH',
        location: `system${blk.subPath}`,
        evidence: h.excerpt,
        fix: 'Remove per-turn timestamp/UUID/ID from static system instructions and append dynamic session metadata only at the final user message tail.'
      });
    }
    if (blk.hasCacheControl && sawVolatileInSystem) {
      findings.push({
        code: 'VOLATILE_CONTENT_BEFORE_CACHE_BREAKPOINT',
        severity: 'CRITICAL',
        location: `system${blk.subPath}.cache_control`,
        evidence: 'Dynamic token detected in system prefix at or ahead of cache_control breakpoint.',
        fix: 'Split volatile metadata out of cached block so every byte up to the breakpoint is strictly invariant across turns.'
      });
    }
  }

  // 2. Inspect `tools[]` deterministic ordering
  let canonicalTools = null;
  let toolsReordered = false;
  let toolsFingerprintBefore = null;
  let toolsFingerprintAfter = null;
  if (tools.length > 0) {
    const rawToolsJson = JSON.stringify(tools);
    totalStaticPrefixChars += rawToolsJson.length;
    toolsFingerprintBefore = fnv1aHex(rawToolsJson);

    tools.forEach((t, idx) => {
      if (t && typeof t === 'object' && t.cache_control) {
        totalCacheBreakpoints++;
        detectedAnthropicWire = true;
      }
      for (const h of scanVolatileMatches(JSON.stringify(t))) {
        findings.push({
          code: `TOOL_SCHEMA_${h.kind}`,
          severity: 'HIGH',
          location: `tools[${idx}]`,
          evidence: h.excerpt,
          fix: 'Strip dynamic timestamps or random IDs from tool descriptions/schemas so tool definitions remain byte-identical across turns.'
        });
      }
    });

    const sortedTools = [...tools].map(canonicalSortDeep).sort((a, b) => toolSortKey(a).localeCompare(toolSortKey(b)));
    const canonicalToolsJson = JSON.stringify(sortedTools);
    toolsFingerprintAfter = fnv1aHex(canonicalToolsJson);
    toolsReordered = rawToolsJson !== canonicalToolsJson;
    canonicalTools = sortedTools;
    if (toolsReordered) {
      findings.push({
        code: 'NON_CANONICAL_TOOL_SCHEMA_ORDER',
        severity: 'MEDIUM',
        location: 'tools[]',
        evidence: `Raw tools fingerprint ${toolsFingerprintBefore} differs from canonical sorted fingerprint ${toolsFingerprintAfter}.`,
        fix: 'Sort tools[] alphabetically by tool name and sort JSON schema keys canonically before sending to prevent silent prefix invalidation.'
      });
    }
  }

  // 3. Inspect leading messages
  messages.forEach((msg, idx) => {
    if (!msg || typeof msg !== 'object') return;
    const role = String(msg.role || '').toLowerCase();
    const isPrefixRole = (role === 'system' || role === 'developer') || idx === 0;
    const blocks = extractTextFromContent(msg.content);
    let volatileHere = false;
    for (const blk of blocks) {
      if (role === 'system' || role === 'developer') totalStaticPrefixChars += blk.text.length;
      if (blk.hasCacheControl) {
        totalCacheBreakpoints++;
        detectedAnthropicWire = true;
      }
      if (isPrefixRole) {
        for (const h of scanVolatileMatches(blk.text)) {
          volatileHere = true;
          findings.push({
            code: h.kind,
            severity: role === 'system' || role === 'developer' ? 'HIGH' : 'MEDIUM',
            location: `messages[${idx}](${role})${blk.subPath}`,
            evidence: h.excerpt,
            fix: 'Move dynamic per-request variables out of the leading message prefix into the final user turn.'
          });
        }
      }
      if (blk.hasCacheControl && (volatileHere || sawVolatileInSystem)) {
        findings.push({
          code: 'VOLATILE_CONTENT_BEFORE_CACHE_BREAKPOINT',
          severity: 'CRITICAL',
          location: `messages[${idx}].content${blk.subPath}.cache_control`,
          evidence: 'Volatile prefix content appears ahead of an explicit cache_control breakpoint.',
          fix: 'Ensure all system/prefix content preceding cache_control is 100% byte-identical across turns.'
        });
      }
    }
  });

  const resolvedProvider = providerRaw !== 'auto' ? providerRaw : (detectedAnthropicWire ? 'anthropic' : 'openai');
  if (resolvedProvider === 'anthropic') {
    if (totalCacheBreakpoints > 4) {
      findings.push({
        code: 'ANTHROPIC_BREAKPOINT_LIMIT_EXCEEDED',
        severity: 'CRITICAL',
        location: 'cache_control',
        evidence: `Found ${totalCacheBreakpoints} cache_control breakpoints (Anthropic hard limit is 4).`,
        fix: 'Consolidate cache_control markers to at most 4 breakpoints.'
      });
    } else if (totalCacheBreakpoints === 0 && totalStaticPrefixChars >= 4096) {
      findings.push({
        code: 'ANTHROPIC_LARGE_PREFIX_MISSING_CACHE_CONTROL',
        severity: 'HIGH',
        location: 'system/tools',
        evidence: `Detected ${totalStaticPrefixChars} chars of static prefix with 0 explicit cache_control breakpoints.`,
        fix: 'Attach cache_control: { "type": "ephemeral" } to the final static system block and/or final tool definition.'
      });
    }
  }

  let contractWasteMath = null;
  if (ratesOverride && findings.length > 0) {
    const inp = Number(ratesOverride.input_usd_1m);
    const cr = Number(ratesOverride.cache_read_usd_1m);
    const reqs = Number(ratesOverride.monthly_requests || 0);
    const tok = Number(ratesOverride.prefix_tokens || Math.round(totalStaticPrefixChars / 4));
    if (Number.isFinite(inp) && Number.isFinite(cr) && inp > cr && reqs > 0 && tok > 0) {
      const deltaPerReq = ((inp - cr) * tok) / 1e6;
      contractWasteMath = {
        valuation_basis: 'CUSTOMER_RATES_OVERRIDE_ARITHMETIC',
        prefix_tokens_used: tok,
        monthly_requests: reqs,
        avoidable_monthly_spend_usd: Number((deltaPerReq * reqs).toFixed(2))
      };
    }
  }

  const criticalOrHigh = findings.filter(f => f.severity === 'CRITICAL' || f.severity === 'HIGH').length;
  return {
    cache_ready: findings.length === 0,
    status: findings.length === 0 ? 'PASS_CACHE_SAFE' : 'CACHE_BREAKERS_DETECTED',
    simulation: false,
    privacy_mode: redactedHashes.length > 0 && system === undefined && messages.length === 0 ? 'ZERO_EGRESS_REDACTED_HASH' : 'STANDARD_PAYLOAD',
    provider_evaluated: resolvedProvider,
    ci_exit_code: criticalOrHigh > 0 ? 2 : 0,
    summary: {
      findings_total: findings.length,
      critical_or_high_findings: criticalOrHigh,
      static_prefix_chars_observed: totalStaticPrefixChars,
      anthropic_cache_breakpoints_observed: totalCacheBreakpoints,
      multi_turn_drift_pairs: multiTurnDriftPairs,
      tools_count: tools.length,
      tools_reordered_by_canonicalizer: toolsReordered,
      tools_fingerprint_before: toolsFingerprintBefore,
      tools_fingerprint_after: toolsFingerprintAfter
    },
    contract_waste_estimate: contractWasteMath,
    findings,
    patched_artifacts: {
      canonical_tools: toolsReordered ? canonicalTools : null,
      recommended_anthropic_breakpoint_order: resolvedProvider === 'anthropic'
        ? ['tools[last] (ephemeral)', 'system[last_static] (ephemeral)', 'messages[stable_history_boundary] (ephemeral)']
        : null
    }
  };
}
