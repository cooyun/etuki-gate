// One tool-call result shape for every place a tool runs (Cloudflare edge, gw-sg compute node, GitHub runner, local npm).
import { keyInfo, keyInfoText } from './key-info.mjs';
import { FAILED_STATUSES } from './tools.mjs';

export function toolResult(name, out) {
  const key_info = keyInfo(name, out);
  const failed = FAILED_STATUSES.has(out?.status) || out?.status === 'TOOL_ERROR';
  return { content: [{ type: 'text', text: keyInfoText(key_info) }, { type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: { key_info, ...out }, isError: failed };
}

/** Throttle progress callbacks to one per interval (the last one always passes when flush() is called). */
export function throttle(fn, everyMs = 1000) {
  let last = 0, pending = null;
  const f = (p) => { const now = Date.now(); if (now - last >= everyMs) { last = now; pending = null; fn(p); } else pending = p; };
  f.flush = () => { if (pending) { fn(pending); pending = null; } };
  return f;
}

export function progressText(p) {
  if (!p) return '';
  const part = p.partial ? ` \u00b7 priced ${p.partial.priced ?? 0} \u00b7 billed $${p.partial.billed_usd ?? '0'} \u00b7 ledger $${p.partial.ledger_usd ?? '0'} \u00b7 recoverable $${p.partial.recoverable_usd ?? '0'} \u00b7 ${p.partial.findings ?? 0} findings` : '';
  return `${p.message || p.phase || ''}${p.total ? ` ${p.done}/${p.total}` : ''}${part}`.trim();
}
