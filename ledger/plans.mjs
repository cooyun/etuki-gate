// Plans: every plan can call every tool and every API; plans differ only in limits.
// Prices map to the Paddle price ids already configured in Cloudflare (NEXT_PUBLIC_PADDLE_PRICE_*).

export const PLANS = [
  { id: 'free', name: 'Free', audience: 'Try everything', price: { monthly: 0 },
    pitch: 'Every tool, browser-local bill audit and the full model ledger. No account.',
    limits: { hosted_calls_per_day: 200, rows_per_call: 2000, explain_depth: 2, time_machine_days: 30, fingerprint_matches: 3, alerts: 0, signed_reports_per_month: 0, ci_repos: 0, seats: 1, scoped_access_keys: 0, webhooks: false, history_days: 7, export: false, support: 'Community' } },
  { id: 'developer', checkout: { monthly: 'BILL_DEV_MONTHLY' }, name: 'Developer', audience: 'Individual engineers', price: { monthly: 19 },
    pitch: 'For one person running Claude Code, Cursor, Codex or Gemini CLI every day.',
    limits: { hosted_calls_per_day: 3000, rows_per_call: 50000, explain_depth: 3, time_machine_days: 180, fingerprint_matches: 10, alerts: 10, signed_reports_per_month: 2, ci_repos: 1, seats: 1, scoped_access_keys: 0, webhooks: false, history_days: 90, export: true, support: 'Email, 2 business days' } },
  { id: 'pro', checkout: { monthly: 'BILL_PRO_MONTHLY', yearly: 'PRO_499' }, name: 'Pro', audience: 'Consultants and heavy users', price: { monthly: 79, yearly: 499 },
    pitch: 'Multi-provider reconciliation, webhooks and a year of price history.',
    limits: { hosted_calls_per_day: 15000, rows_per_call: 500000, explain_depth: 4, time_machine_days: 730, fingerprint_matches: 25, alerts: 50, signed_reports_per_month: 10, ci_repos: 5, seats: 1, scoped_access_keys: 0, webhooks: true, history_days: 365, export: true, support: 'Email, 1 business day' } },
  { id: 'team', checkout: { monthly: 'BILL_BUSINESS_MONTHLY' }, name: 'Team', audience: 'Engineering teams up to 10', price: { monthly: 299 },
    pitch: 'Org-wide CI cache gates, private channel-trust monitoring run on your own CI, team spend attribution and monthly finance packs.',
    limits: { hosted_calls_per_day: 75000, rows_per_call: 5000000, explain_depth: 4, time_machine_days: null, fingerprint_matches: 50, alerts: 250, signed_reports_per_month: null, ci_repos: null, seats: 10, scoped_access_keys: 10, webhooks: true, history_days: null, export: true, support: 'Shared Slack/email, same business day' } },
  { id: 'enterprise', checkout: { monthly: 'BILL_ENTERPRISE_MONTHLY' }, name: 'Enterprise', audience: 'Finance-grade governance', price: { monthly: 999, from: true },
    pitch: 'Dedicated collector node, private contract rates, private deployment and a written uptime commitment in the order form.',
    limits: { hosted_calls_per_day: 500000, rows_per_call: 50000000, explain_depth: 4, time_machine_days: null, fingerprint_matches: 100, alerts: null, signed_reports_per_month: null, ci_repos: null, seats: null, scoped_access_keys: 50, webhooks: true, history_days: null, export: true, support: 'Named engineer; uptime commitment in the order form' } },
];
export const ONE_TIME = [
  { id: 'audit_pack', checkout: { once: 'FULL_AUDIT_29' }, name: 'Signed Audit Pack', price: 29, pitch: 'One server-signed reconciliation report for up to 100 priced rows, plus 30 days of Pro limits.', grants_plan: 'pro', grants_days: 30 },
];

export const LIMIT_LABELS = {
  hosted_calls_per_day: 'Hosted MCP / API calls per day', rows_per_call: 'Usage rows per audit call', explain_depth: 'Variance explanation depth',
  time_machine_days: 'Price time machine look-back (days)', fingerprint_matches: 'Bill fingerprint matches returned', alerts: 'Price / tier alerts',
  signed_reports_per_month: 'Signed reports per month', ci_repos: 'Repositories with CI cache gate', seats: 'Seats', scoped_access_keys: 'Scoped access keys (CI / per-project)', webhooks: 'Webhooks',
  history_days: 'Stored audit history (days)', export: 'CSV / JSON export', support: 'Support',
};

/** Literal env accesses so Next.js inlines them at build time. */
export function paddlePriceIds() {
  return {
    developer: { monthly: process.env.NEXT_PUBLIC_PADDLE_PRICE_BILL_DEV_19 || null },
    pro: { monthly: process.env.NEXT_PUBLIC_PADDLE_PRICE_BILL_PRO_79 || null, yearly: process.env.NEXT_PUBLIC_PADDLE_PRICE_PRO_499 || null },
    team: { monthly: process.env.NEXT_PUBLIC_PADDLE_PRICE_BILL_BIZ_299 || null },
    enterprise: { monthly: process.env.NEXT_PUBLIC_PADDLE_PRICE_BILL_ENT_999 || null },
    audit_pack: { once: process.env.NEXT_PUBLIC_PADDLE_PRICE_FULL_AUDIT_29 || null },
  };
}

export const planById = (id) => PLANS.find((p) => p.id === id) || PLANS[0];

/** Map a paid-ledger row (tier / price_code of any historical SKU) onto the current plan ladder. Caller checks activePaid(). */
export function planFromPaidRow(row) {
  if (!row) return 'free';
  const code = `${row.price_code || ''} ${row.tier || ''}`.toUpperCase();
  if (/ENTERPRISE|ENT_|TAKEOVER|PARTNER/.test(code)) return 'enterprise';
  if (/BUSINESS|BIZ_|TEAM/.test(code)) return 'team';
  if (/PRO|SUITE|BUNDLE|FULL_AUDIT|AUDIT_29|AUDITOR|AUDIT_49|PIN_500/.test(code)) return 'pro';
  if (/DEV|STUDIO/.test(code)) return 'developer';
  return 'developer';
}
