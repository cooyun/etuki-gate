# Etuki FinOps MCP: signed LLM API price ledger

<img src="logo-400.png" width="72" align="right" alt="Etuki">

MCP server for AI API cost work on a signed price ledger: exact bill reconciliation, prompt-cache economics,
long-context tiers and same-model routing across vendors, clouds and routers. Vendor pricing pages come first,
public datasets are cross-checks, every price carries its source and retrieval time, and an unknown price is
`null`, never $0. All 22 tools are read-only.

- Website: https://www.etuki.com · free tools: https://www.etuki.com/free
- Hosted endpoint (Streamable HTTP, no install, no account): `https://www.etuki.com/api/v1/mcp`
- MCP Registry: `io.github.cooyun/etuki-finops-mcp` · npm: [`etuki-finops-mcp`](https://www.npmjs.com/package/etuki-finops-mcp)

## Connect

Remote:

```json
{ "mcpServers": { "etuki": { "url": "https://www.etuki.com/api/v1/mcp" } } }
```

Local stdio (usage data stays on your machine; set `ETUKI_OFFLINE=1` to use only the packaged snapshot):

```json
{ "mcpServers": { "etuki": { "command": "npx", "args": ["-y", "etuki-finops-mcp"] } } }
```

## Tools (22)

| Tool | What it does |
|---|---|
| `attribute_team_spend_waste` | Team spend attribution |
| `audit_prompt_cache_payload` | Audit prompt-cache payload |
| `get_model_identity` | Gateway model identity |
| `analyze_same_model_cache` | Same-model cache economics |
| `detect_model_downgrade_and_substitution` | Bill fingerprinting |
| `auto_route_task_by_quality_tier` | Route a task to the cheapest of your agent’s models without lowering quality |
| `discover_and_probe_account_models` | New model radar |
| `compress_and_fold_context` | Context folding |
| `pin_single_model_prefix_cache` | Prefix cache TTL plan |
| `reconcile_usage_receipt` | Receipt reconciliation |
| `optimize_prompt_cache_layout` | Prompt layout plan |
| `check_context_cliff` | Context tier boundaries |
| `list_supported_models` | Model ledger search |
| `channel_trust_check` | Channel trust check |
| `get_compute_job` | Result of a large job running off the edge |
| `route_plan` | Routing plans across the models and channels you can call |
| `ledger_proof` | Price provenance: past prices, history, evidence, proofs and disputes |
| `market_compare` | Market view: channel spreads, price moves, vendor lead time, source disagreements, percentile |
| `cache_planner` | Prompt-cache planning: schedule, break-even, eligibility, chargeback, keep-alive |
| `context_cost` | Context size economics across models: tier matrix, crossovers, 1T curve, trimming |
| `finance_plan` | Finance: budget runway, commit break-even, invoice lines, unit economics, showback, reasoning budget |
| `bill_forensics` | Billing arithmetic from counters and a charge: which model, missing counter, counter lint, conventions |

The live list with full schemas: `GET https://www.etuki.com/api/v1/mcp`.

## What is in this repository

- `index.mjs`: the stdio MCP server (same code as the npm package)
- `ledger/`: the ledger kernel: collection, consolidation, signing, Merkle proofs, pricing
- `compute/`: the optional compute node for large audits
- `action.yml`: GitHub Action for a prompt-cache / cost gate in CI

Prices are not stored in this repository; the server reads the signed ledger at https://www.etuki.com/api/v1/ledger.

## License

MIT
