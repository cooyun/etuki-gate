#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { auditPromptCachePayload } from './prompt-cache-surgeon.mjs';

const args = process.argv.slice(2);
const auditIdx = args.indexOf('--audit-payload');
if (auditIdx !== -1) {
  const filePath = args[auditIdx + 1];
  if (!filePath) {
    console.error('Usage: etuki-gate --audit-payload <request-payload.json>');
    process.exit(1);
  }
  const raw = JSON.parse(await readFile(filePath, 'utf8'));
  const report = auditPromptCachePayload(raw);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exit(report.ci_exit_code);
} else if (args.some(arg => ['--test', '--baseline', '--current', '--model', '--ci-gate'].includes(arg))) {
  await import('./policy-gate.mjs');
} else {
  await import('./index.mjs');
}