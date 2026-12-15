// Deterministic, zero-simulation Prompt-Cache Payload Surgeon.
// Inspects real OpenAI / Anthropic / DeepSeek / Gemini API request payloads (`system`, `messages`, `tools`)
// to detect byte-level prefix cache breakers before deployment or inside CI/CD PR gates.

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
  description: 'WHEN TO USE: Performs 100% real, deterministic static analysis on an actual OpenAI/Anthropic/DeepSeek request payload (`system`, `messages`, `tools`) to locate exact prompt-cache prefix breakers (timestamps, UUIDs, request IDs, unsorted tool schemas, or invalid Anthropic cache_control breakpoints) and returns byte-stabilized canonical `tools[]` plus actionable patch directives. Zero simulation, zero fabricated savings, zero external network calls.',
  annotations: {
    title: 'Audit & Patch Real Prompt-Cache Request Payload',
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
      system: {
        type: 'array',
        description: 'Optional Anthropic-style top-level system array of text blocks.'
      },
      messages: {
        type: 'array',
        description: 'Actual chat messages array (each with role and string/block content).'
      },
      tools: {
        type: 'array',
        description: 'Actual tool/function schema definitions array to check for deterministic byte ordering.'
      }
    }
  }
};

export function auditPromptCachePayload(input = {}) {
  const providerRaw = String(input.provider || 'auto').toLowerCase();
  const system = input.system;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const tools = Array.isArray(input.tools) ? input.tools : [];

  if (system === undefined && messages.length === 0 && tools.length === 0) {
    return {
      status: 'INVALID_PAYLOAD',
      simulation: false,
      ci_exit_code: 1,
      error: 'Provide at least one real field: system, messages[], or tools[].'
    };
  }

  const findings = [];
  let totalCacheBreakpoints = 0;
  let totalStaticPrefixChars = 0;
  let detectedAnthropicWire = providerRaw === 'anthropic';

  // 1. Inspect top-level `system` (Anthropic / Gemini style)
  const systemBlocks = extractTextFromContent(system);
  let sawVolatileInSystem = false;
  for (const blk of systemBlocks) {
    totalStaticPrefixChars += blk.text.length;
    if (blk.hasCacheControl) {
      totalCacheBreakpoints++;
      detectedAnthropicWire = true;
    }
    const hits = scanVolatileMatches(blk.text);
    for (const h of hits) {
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

  // 2. Inspect `tools[]` deterministic ordering & breakpoints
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
      const hits = scanVolatileMatches(JSON.stringify(t));
      for (const h of hits) {
        findings.push({
          code: `TOOL_SCHEMA_${h.kind}`,
          severity: 'HIGH',
          location: `tools[${idx}]`,
          evidence: h.excerpt,
          fix: 'Strip dynamic timestamps or random IDs from tool descriptions/schemas so tool definitions remain byte-identical across turns.'
        });
      }
    });

    const sortedTools = [...tools]
      .map(canonicalSortDeep)
      .sort((a, b) => toolSortKey(a).localeCompare(toolSortKey(b)));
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

  // 3. Inspect leading system/developer messages + breakpoints across all messages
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
        const hits = scanVolatileMatches(blk.text);
        for (const h of hits) {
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

  // 4. Provider-specific breakpoint rules
  if (resolvedProvider === 'anthropic') {
    if (totalCacheBreakpoints > 4) {
      findings.push({
        code: 'ANTHROPIC_BREAKPOINT_LIMIT_EXCEEDED',
        severity: 'CRITICAL',
        location: 'cache_control',
        evidence: `Found ${totalCacheBreakpoints} cache_control breakpoints (Anthropic hard limit is 4).`,
        fix: 'Consolidate cache_control markers to at most 4 breakpoints: last tool, static system block, and up to 2 stable conversation turns.'
      });
    } else if (totalCacheBreakpoints === 0 && totalStaticPrefixChars >= 4096) {
      findings.push({
        code: 'ANTHROPIC_LARGE_PREFIX_MISSING_CACHE_CONTROL',
        severity: 'HIGH',
        location: 'system/tools',
        evidence: `Detected ${totalStaticPrefixChars} chars (~${Math.round(totalStaticPrefixChars / 4)} est. tokens) of static prefix with 0 explicit cache_control breakpoints.`,
        fix: 'Attach cache_control: { "type": "ephemeral" } to the final static system block and/or final tool definition.'
      });
    }
  }

  const criticalOrHigh = findings.filter(f => f.severity === 'CRITICAL' || f.severity === 'HIGH').length;
  return {
    status: findings.length === 0 ? 'PASS_CACHE_SAFE' : 'CACHE_BREAKERS_DETECTED',
    simulation: false,
    provider_evaluated: resolvedProvider,
    ci_exit_code: criticalOrHigh > 0 ? 2 : 0,
    summary: {
      findings_total: findings.length,
      critical_or_high_findings: criticalOrHigh,
      static_prefix_chars_observed: totalStaticPrefixChars,
      anthropic_cache_breakpoints_observed: totalCacheBreakpoints,
      tools_count: tools.length,
      tools_reordered_by_canonicalizer: toolsReordered,
      tools_fingerprint_before: toolsFingerprintBefore,
      tools_fingerprint_after: toolsFingerprintAfter
    },
    findings,
    patched_artifacts: {
      canonical_tools: toolsReordered ? canonicalTools : null,
      recommended_anthropic_breakpoint_order: resolvedProvider === 'anthropic'
        ? ['tools[last] (ephemeral)', 'system[last_static] (ephemeral)', 'messages[stable_history_boundary] (ephemeral)']
        : null
    }
  };
}