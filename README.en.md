# Azure Cost Analyzer

[Português (Brasil)](./README.md) | [English](./README.en.md)

Investigate what changed in your Azure bill, inspect the source rows behind each movement, and identify what still needs verification. The CLI provides **offline FOCUS CSV investigation without Azure login**, alongside the existing live-environment analysis and reporting commands.

## Start without credentials: a reproducible investigation

After installing the project:

```bash
cost-analyzer investigate --demo --output ./investigation-demo.html
# Or, from the repository after npm install:
node dist/cli/index.js investigate --demo --format json
```

The **entirely synthetic** example has a verifiable answer: BRL increased by **830**, comprising +450 for a VM, −20 for Storage, +100 from a smaller credit, and +300 from a reservation purchase. USD increased by 2, reported separately. An upfront purchase is not increased consumption; a smaller credit can increase the bill without any new resources.

The standalone HTML opens directly in a browser: no server, JavaScript, Azure calls, data uploads, or resource-change commands.

### Investigate your own FOCUS files

Download **FOCUS cost and usage CSVs** through [Cost Management exports](https://learn.microsoft.com/azure/cost-management-billing/costs/tutorial-improved-exports). Include every file/partition for both billing periods with the same scope. Legacy actual/amortized datasets are not automatically converted.

```bash
cost-analyzer investigate \
  --input ./august.csv \
  --input ./september-part-1.csv \
  --input ./september-part-2.csv \
  --baseline 2026-08 \
  --current 2026-09 \
  --output ./investigation.html

cost-analyzer investigate --input ./focus.csv \
  --baseline 2026-08 --current 2026-09 --format json > investigation.json
```

The investigation preserves credits and refunds, reconciles each currency separately, and provides service/resource/charge-category breakdowns sorted by absolute movement. These are alternative views of the same total, not additive savings. Every driver links to its source file, CSV record and physical lines, with a SHA-256 source fingerprint. Charges without resource IDs are retained; missing currency periods and repeated rows are flagged. JSON monetary values are exact decimal strings, not floating-point calculations.

The scope comparison highlights provider/account/subaccount combinations observed in only one period, with their amounts and source rows. It matches exact `ProviderName`, `BillingAccountId` and `SubAccountId` values per currency; spelling differences count as distinct scopes. Rows missing any of these identifiers are reported separately but remain in the totals. A scope observed in both periods does not prove that all charges or partitions are present.

The billing bridge separates usage, credits, purchases, taxes, adjustments and corrections with source evidence. When homogeneous usage data exists in both periods, a second bridge separates **quantity effect** from **observed blended unit-cost effect**. In the demo, the VM's +450 consists of +200 from quantity (100 → 120 hours at baseline blended unit cost) and +250 from observed unit cost. This does **not** prove a tariff increase: discounts, currency exchange or composition can affect the latter.

Decomposition requires `PricingQuantity`, `PricingUnit`, `ProviderName`, `BillingAccountId`, `SubAccountId`, `ResourceId`, `SkuId`, `x_SkuMeterId` and `PricingCategory`. Region, pricing model and `CommitmentDiscountId` are also kept separate. Missing/invalid/nonpositive quantities, negative usage charges, corrections (`ChargeClass`) or a group present in only one period remain explicitly inconclusive; billed amounts are retained. The basic investigation still works without these additional columns.

Formula: quantity effect = `baselineCost × (currentQuantity − baselineQuantity) / baselineQuantity`; observed unit-cost effect = `delta − quantityEffect`. Division truncates at 18 decimal places and leaves the residual in the second effect, so the bridge reconciles exactly. Monthly duration is not normalized: quantity means total billed volume.

**Input contract:** comma-separated UTF-8 CSV; quoted fields, escaped quotes, BOM and CRLF are supported. Required columns: `BillingPeriodStart`, `BillingPeriodEnd`, `BillingCurrency`, `BilledCost`, `ServiceName`, `ChargeCategory`. Keep `ProviderName`, `BillingAccountId`, `SubAccountId`, `ResourceId` and `ResourceName` when available to preserve scope attribution. Other columns are accepted but not included in the output. This is not a full FOCUS conformance validator; see the [official schema](https://learn.microsoft.com/azure/cost-management-billing/dataset-schema/cost-usage-details-focus).

**Explicit limits:** compares `BilledCost`, not amortized `EffectiveCost`. Periods use the month of `BillingPeriodStart`, not the consumption month. Billing cycles are not prorated or duration-normalized. Rows do not prove complete exports, finalized invoices or equivalent scopes. Missing charges do not prove resource deletion; a cost movement does not prove technical causality or realized savings. Tariff and exchange-rate changes are not inferred; quantity decomposition requires the additional evidence described above.

### Online analysis integrity and operational safeguards

High-risk actions and every `DELETE`/`CLEANUP` require the exact confirmation `CONFIRMO`. Refusal, empty input or EOF stops the script with exit code 1 before applying the action or continuing to subsequent resources; dry-run needs no confirmation. **Deletion has no automatic rollback:** `az resource show` saves metadata, not data backups or a deployable ARM template. Restore manually using validated data backups and original IaC; the plan no longer suggests deploying metadata JSON as a recovery mechanism.

Summary, per-resource, tagged and history queries **automatically retrieve every page** indicated by `nextLink`, preserving the original query body and SDK authentication. Every request respects QPU pacing and HTTP 429 handling. No totals or coverage are cached/published if any page fails. Unexpected endpoints/subscriptions, repeated continuation tokens or incompatible columns fail explicitly rather than producing partial data or loops. Online consolidation rejects mixed currencies: use separate `--subscription` exports or the offline per-currency investigation. Individual detector failures remain visible as partial coverage in exported reports, `detect`/`recommend` warnings and `/api/summary`'s `warnings`. List APIs preserve their response shape and expose `X-Analysis-Partial`. Valid findings from other detectors are retained; no findings does not prove no waste.

FOCUS investigations separate rows with `CommitmentDiscountId` from commitment-like rows with no identifier. This reports observed coverage, but does not confirm utilization, expiration, contracted price or realized cash release. Live reports still do not query commitment coverage/utilization.

Uncompressed CSVs are read incrementally, including files larger than 50 MiB. Evidence and reports still reside in memory: there is a combined limit of **250,000 selected rows** and **64 Mi UTF-16 code units in their fields**, plus 8 Mi UTF-16 code units per CSV record. Memory use and report size grow with the evidence; assess machine capacity before processing large volumes. Amounts support up to 18 fractional and 30 integer digits, including scientific notation within those limits. Invalid data fails the investigation rather than silently dropping charges. Identical files are rejected; repeated rows are retained with a warning because they can be legitimate. Rows outside the two selected periods are counted as excluded. Results are deterministic for the same files, input order and periods.

As a reference, a local synthetic test with 120,000 selected rows and a 55.6 MiB CSV peaked at approximately 652 MiB of resident memory and produced a 115 MiB JSON report. These figures vary by data, format, and environment; they are not a capacity guarantee.

HTML defaults to `azure-cost-investigation.html`; JSON goes to stdout unless `--output` is provided. Output files **never overwrite existing files** and use POSIX permissions `0600`. Review reports before sharing: they contain resource identifiers and financial values. Community bug reports should use the synthetic demo or an anonymized reproduction, never real invoices. The initial HTML investigation interface is in Brazilian Portuguese; JSON field names and CLI flags are in English.

## Features

- **Spend worklist in the exported HTML:** service-specific review steps and every resource returned by billing, even without idle findings. Shows period and monthly costs, ownership when known, and an unreconciled difference against the consolidated total; missing prices are not invented and spend is not claimed as savings.
- **Explicit collection coverage:** detector failures produce a partial-analysis warning in the CLI and report. SQL falls back to CPU when DTU is unsupported; missing metric samples are not converted into zero utilization. No findings does not certify efficiency.

- **Offline FOCUS investigation**: exact per-currency billing-change breakdowns with source-line evidence and a credential-free synthetic demonstration
- Azure Cost Management aggregation by service, resource group, location, or tags
- Cost trend analysis, anomaly detection, and simple forecasting
- Idle resource detection for VMs, App Services, **App Service Plans** (empty or underutilized), Storage, SQL, disks, public IPs, and load balancers
- **FinOps Decision Engine**: classifies every recommendation by execution readiness (executable now, validate first, investigate, historical only) and splits total savings into confirmed, probable, and unconfirmed
- **Aging & Ownerless Resources**: uses Azure Resource Graph to confirm the real creation date of every resource (never estimated) and flags the ones older than 180 days, with real billed cost and no owner tag — a governance risk even when the resource is not idle
- **Forgotten Non-Production Environments Detector**: identifies dev/test/staging resources (by name or environment tag) with a confirmed age via Resource Graph and real billed cost, to catch what is not idle but also should not still exist
- **Cost Anomalies with Root Cause**: on top of flagging a statistically abnormal month, it pinpoints which service or resource group was mostly responsible for the deviation, reusing the same cost breakdown already fetched
- **Tag Governance Report**: owner, environment, and cost center tag coverage for resources observed by detectors, ranked by subscription and resource group; not a complete inventory
- **Costs by current tags**: observed resource costs grouped by application/customer/project in the available inventory, with explicit coverage gaps
- **FinOps Maturity Score**: a 0 to 100 score (with fixed, documented weights) summarizing cost optimization, owner tagging, environment/cost-center tagging, and aging/forgotten resource control into a single executive metric
- **Safe remediation playbooks**: every remediation plan now includes an impact analysis, a success criterion, and a "when not to run" rule, in addition to pre-checks, apply steps, and rollback
- Prioritized optimization recommendations with heuristic, risk, and effort scoring. The legacy `roi` field is a priority score, not financial ROI.
- **Automatic executive summary** in plain language at the top of the report
- **Executable remediation plan**: ready-to-run `az` commands with pre-checks, rollback and equivalent Terraform/Bicep snippets, plus an `apply-remediation.sh` script that is dry-run by default
- **Run-to-run comparison** (cost diff): what changed since the last report and which service or resource group drove it
- **Waste by owner** (showback/chargeback): waste attributed through owner/team/cost center tags, with a tag coverage indicator
- **Savings estimates**: uses Retail Prices API prices where available and identifies heuristic fallbacks
- **Auditable evidence on every finding**: observation window, number of data points collected, metrics used, price source, and confidence level
- **Scorecard inspired by the Well-Architected Framework** (Cost Optimization pillar): eight controls, with a score and grade only when all can be assessed
- **Cost of inaction**: comparing reports provides retrospective estimates and projections, not verified losses or realized savings
- **Commitment coverage in FOCUS investigations**: separates rows with `CommitmentDiscountId` from commitment-like reservation/Savings Plan rows without an identifier, by currency and period; does not confirm utilization, expiration, cash release, or realized savings
- **Controlled local or remote dashboard**: Express with Host allowlisting, `no-store` responses, shared TTL caches, and HTTP basic authentication required for remote binding
- Updated compatible Azure SDK, OCLIF, and test/tooling dependencies; Node.js 22+ and reproducible lockfile
- CI across Node.js 22 and 24, unit/integration/E2E tests, npm audit, and CodeQL
- Local Express dashboard with analysis, coverage warnings, and cost breakdowns
- Strict TypeScript, Zod validation, Winston logging, Vitest coverage, ESLint, and Prettier

## Installation

There are two ways to run Azure Cost Analyzer, depending on your scenario.
Node.js 22 or later is required.

### Option 1 — Standard install (recurring use)

Ideal for development machines or environments where you'll run the CLI frequently.

```bash
npm ci
npm run build
npm install -g .
```

### Option 2 — One-off run via Azure Cloud Shell (no install)

Ideal for a quick analysis directly in Azure Cloud Shell, without cloning or permanently installing anything.

> **Important:** use Cloud Shell in **Bash** mode (not PowerShell) to run the command below. This example saves to the current directory and works even when Cloud Shell is started without storage.

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "./azure-cost-report.html"
```

`npx` downloads the repository, runs the build automatically (via the `prepare` script), and executes the `export` command once. Since Cloud Shell is already authenticated (implicit `az login`), the analysis uses the same session identity.

**No need to configure `AZURE_SUBSCRIPTION_ID` or a `.env` file:** if no subscription is passed via `--subscription`, the `export` command automatically discovers and analyzes **every enabled subscription** the authenticated identity can access in its tenant, consolidating costs, idle resources, and recommendations from all of them into a single report.

#### Cloud Shell with mounted storage

If Cloud Shell is connected to storage, you can also save the report to the persistent `clouddrive` directory:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "$HOME/clouddrive/azure-cost-report.html"
```

Without storage, the report and optional remediation script are written to the Cloud Shell session's temporary filesystem. According to the [official documentation for ephemeral sessions](https://learn.microsoft.com/en-us/azure/cloud-shell/get-started/ephemeral), these files are deleted when the session ends; download or transfer the report before closing/restarting Cloud Shell if you want to keep it. With storage mounted, the `clouddrive` path persists across sessions ([how Cloud Shell storage persists files](https://learn.microsoft.com/en-us/azure/cloud-shell/persisting-shell-storage)).

#### Cost Management query quota (QPU)

The Azure Cost Management API charges each query in **QPU (Query Processing Units)**: roughly **1 QPU per month of data requested**. Limits are enforced **per tenant**:

| Window | Limit |
| --- | --- |
| 10 seconds | 12 QPU |
| 1 minute | 60 QPU |
| 1 hour | 600 QPU |

Four subscriptions with `--period 3` therefore consume 12 QPU and exhaust the 10-second window. The command **paces itself within this quota**, waiting between queries and honoring the cool-down Azure returns on HTTP 429 — so runs across many subscriptions may take a few minutes. The spinner shows when it is waiting on quota.

To speed things up, lower `--period` or narrow the scope with `--subscription`.

Paginated queries reject pages missing `columns` or `rows`, inconsistent structures and invalid continuation links. Partial results are not used or cached; export reports unavailable queries. A valid empty page contains `rows: []`.

Any other command (`costs`, `detect`, `recommend`, `dashboard`) can be run the same way — just swap `export` for the desired command — but those commands require a single subscription (via `--subscription` or `AZURE_SUBSCRIPTION_ID`). The `export` command analyzes all accessible subscriptions unless `--subscription` is provided; `AZURE_SUBSCRIPTION_ID` does not restrict it.

## Configuration

Copy `.env.example` to `.env` and update the values.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `AZURE_SUBSCRIPTION_ID` | No | - | Default subscription for single-subscription commands. `export` analyzes every accessible subscription unless `--subscription` is provided |
| `AZURE_TENANT_ID` | Service principal only | - | Microsoft Entra tenant |
| `AZURE_CLIENT_ID` | Service principal or optional managed identity | - | Client/application id |
| `AZURE_CLIENT_SECRET` | Service principal only | - | Client secret |
| `AUTH_METHOD` | No | `cli` | `cli`, `service-principal`, or `managed-identity` |
| `CACHE_TTL_MINUTES` | No | `15` | In-memory cache TTL |
| `LOG_LEVEL` | No | `info` | `error`, `warn`, `info`, or `debug` |
| `LOG_FORMAT` | No | `auto` | `auto`, `json`, or `text` |
| `DASHBOARD_PORT` | No | `3000` | Dashboard server port |
| `DASHBOARD_HOST` | No | `127.0.0.1` | Bind interface. Remote binding requires HTTP credentials |
| `DASHBOARD_ALLOWED_HOSTS` | No | `localhost,127.0.0.1,::1` | CSV allowlist of accepted Host headers |
| `DASHBOARD_USERNAME` | No | - | HTTP basic username. Configure with `DASHBOARD_PASSWORD` |
| `DASHBOARD_PASSWORD` | No | - | HTTP basic password, at least 16 characters |

## Usage

### 1. Costs command

```bash
cost-analyzer costs --period 3 --group-by service --format table
```

Sample output:

```text
Period: 2026-01-01..2026-03-31
Total: $1105.00 USD
┌───────────────┬──────────┬─────────┐
│ Dimension     │ Name     │ Cost    │
├───────────────┼──────────┼─────────┤
│ Service       │ Compute  │ $205.00 │
│ Service       │ Storage  │ $130.00 │
│ Service       │ Database │ $770.00 │
└───────────────┴──────────┴─────────┘
```

### 2. Detect command

```bash
cost-analyzer detect --resource-type all --threshold 75
```

### 3. Recommend command

```bash
cost-analyzer recommend --min-savings 50 --max-risk medium --limit 10
```

### 4. Dashboard command

```bash
cost-analyzer dashboard --port 3000 --open
```

By default, the server uses `127.0.0.1` and remains local. For remote binding, configure `DASHBOARD_HOST`, `DASHBOARD_ALLOWED_HOSTS`, `DASHBOARD_USERNAME`, and `DASHBOARD_PASSWORD`; the server rejects remote binding without both credentials and protects assets and APIs with HTTP basic. This reduces exposure but does not replace TLS or an authenticated reverse proxy. Costs use the billing currency; estimates use USD prices. Detectors and queries are cached for `CACHE_TTL_MINUTES` to avoid repeated Azure collection.

Dashboard APIs:

- `GET /health`
- `GET /api/costs?period=3&groupBy=service`
- `GET /api/resources/idle`
- `GET /api/recommendations`
- `GET /api/summary`

### 5. Export command

Generates a static HTML report, with the same look as the dashboard, without requiring a running server — ideal for Azure Cloud Shell or hosting as a static site. The report itself is rendered in Brazilian Portuguese; only Azure resource and service names are kept in English.

```bash
cost-analyzer export --period 3 --output ./azure-cost-report.html
```

The generated file already has the data embedded (costs, idle resources, recommendations, executive summary, waste by owner, and the remediation plan) and can be opened directly in a browser or hosted on any static site (Azure Storage Static Website, App Service, etc.).

Without `--subscription`, every enabled subscription visible to the authenticated identity is analyzed and consolidated into the report. To scope it to a single subscription, use `--subscription <id>`.

#### Flags

| Flag | Description |
| --- | --- |
| `--period`, `-p` | Trailing months to analyze (1 to 12, default 1) |
| `--output`, `-o` | Output HTML file path |
| `--subscription`, `-s` | Restrict the analysis to a single subscription |
| `--compare`, `-c` | Path to a previous report (HTML or JSON) to diff against |
| `--owner-tags` | Comma-separated tag keys used for owner attribution and assessment |
| `--initiatives` | Optional JSON manifest of applied initiatives; requires `--business-metrics` |
| `--no-remediation` | Skip the remediation plan and the `apply-remediation.sh` script |
| `--currency` | Currency used for list price lookups (defaults to the subscription billing currency) |

#### Remediation plan

The HTML is created with POSIX `0600` permissions and never overwrites an existing file. A private `apply-remediation.sh` is written next to it unless one already exists; existing scripts are not overwritten. The script **changes nothing by default**: it runs in dry-run mode and only prints the commands.

```bash
# 1. Review what would run
./apply-remediation.sh

# 2. Actually execute
APPLY=true ./apply-remediation.sh

# 3. Or apply to a single resource
APPLY=true ONLY=vm-web01 ./apply-remediation.sh
```

High-risk actions require the operator to type `CONFIRMO` before proceeding. Every block includes the rollback commands as comments.

#### Run-to-run comparison

Keep the generated reports and diff them to see how the environment evolves:

```bash
cost-analyzer export --period 3 --output ./report-august.html
# ... one month later ...
cost-analyzer export --period 3 --output ./report-september.html --compare ./report-august.html
```

The report shows the total variation, the largest movements by service and resource group, and findings that appeared or were not observed again. Absence does not prove resolution.

Comparison requires both reports to record the same selected subscriptions, matching currencies, and complete cost queries and detection. Older reports without these scope metadata cannot be compared; generate a new baseline. Coverage refers to selected subscriptions, not the entire tenant. Query windows may overlap, differ in length, or include an open month: the difference between totals is not necessarily a monthly trend or proof of causality. Percentages are omitted for nonpositive baselines or negative later costs.

The **FinOps Value Ledger** compares costs for fully queried, closed months for findings not observed again. It requires a nonnegative cost row for every billing unit in both periods; a missing row does not prove zero cost. Older reports without the new per-unit evidence remain unmeasured even when the month was covered. An observed reduction proves neither resolution nor causation. The report waits seven days after month-end; keep `--period 3` to cover these months. This check queries per-resource Cost Management data only for subscriptions with previously flagged resources that already have cost evidence, and may consume additional QPUs.

#### Waste by owner

Waste is attributed to an owner from the resource tags (`owner`, `team`, `costCenter`, and others, case-insensitive). When no tag is present, the resource group is used as the ownership boundary. To use your own convention:

```bash
cost-analyzer export --owner-tags responsavel,cost-center
```

The report also shows owner tag coverage, the key maturity indicator for enabling internal chargeback.

#### Real pricing and evidence

When available, prices for each estimate come from the [Azure Retail Prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices), which is public, requires no authentication, and does not consume the tenant quota. If a price cannot be determined, the evidence identifies the heuristic fallback.

Lookups only use meters matching the requested currency and region with simple time units (hour, day, or month), not per-GB or other usage-based rates. Each query is limited to five pages: if more results exist or the response is invalid, no partial price is used and the estimate falls back to a heuristic. List prices and heuristics are projections, not confirmed savings or guaranteed upper bounds.

Selection uses the latest non-future start date for each meter, product, and SKU combination; individual lookups include the date in their evidence. Missing or invalid dates or identities, conflicting rates, and tiered rates are not used as fixed prices; if no eligible price exists, the estimate falls back to a heuristic. The API does not provide an end date, so selection does not prove that the rate remains applicable. The cache is revalidated at the next known effective date, but does not detect newly published prices before its six-hour expiry.

VM list prices are filtered by size and the Windows or Linux operating system reported on the OS disk; the selected product is included in the evidence. Missing size or recognized OS, Spot/Low priority, or explicitly configured special licensing results in a heuristic estimate. Selection does not validate images, all software licensing, or contracts; check these before making decisions.

For managed disks, list pricing selects the matching product and considers the configured Premium SSD performance tier. Shared disks, on-demand bursting, and unrecognized sizes or tiers use a heuristic. This projects only the capacity meter: operations, snapshots, and whether an empty disk is actually billed are not established. For deallocated VMs, a partial sum is never presented as a list price when referenced disks are missing from the inventory.

Every finding carries the evidence behind it:

| Field | Meaning |
| --- | --- |
| Observation window | How many days the resource was observed |
| Data points | How many metric samples support the conclusion |
| Metrics | The measured values, with units |
| Savings basis | `retail-price` (list price) or `heuristic` (coarse average) |
| Confidence | `high`, `medium`, or `low` |

> These are **public list prices**. Enterprise Agreement, CSP, reservation, and Savings Plan discounts are not reflected, so real savings tend to be lower than shown. When a SKU or region has no matching meter, the report falls back to the coarse average and marks the finding with a `heuristic` basis and reduced confidence.

#### Detection accuracy

A FinOps report is only useful when every finding survives pushback from the infrastructure team. These rules exist to eliminate false positives:

| Situation | How it is handled |
| --- | --- |
| Disk attached to a stopped VM | **Not** an orphan. Azure marks it as `Reserved`; only `Unattached` counts as orphaned |
| Stopped (`deallocated`) VM | Never suggested for shutdown (compute already costs zero). Referenced disks are investigated using list prices or heuristics, without confirming charges or future savings |
| Resource with no metric samples | Skipped. An empty series means "never measured" — newly created resource, tier that does not emit the metric, or missing Monitoring Reader — not "idle". At least 3 samples are required |
| Basic dynamic public IP | Skipped: not billed |
| Basic Load Balancer | Skipped: not billed |
| App Service on Free, Shared, Dynamic, or FlexConsumption tiers | Skipped: no fixed cost to save |
| App Service Plan with a stale `numberOfSites` counter | Confirmed via a real listing of the plan's apps before declaring an orphan; never reported from the counter alone |
| Azure SQL `master` database | Skipped: system database |
| Public IP bound to a NAT Gateway or Prefix | Not orphaned, even without an `ipConfiguration` |

Savings are equally faithful: when a retail price is resolved it is used **verbatim**, with no multipliers or artificial floors inflating the figures.

#### App Service Plan as the real billing unit

App Service is billed at the **plan** level (a reservation of VM instances by tier and worker count), not per individual site. That means a paid plan with no apps deployed still incurs its full cost, and a plan whose apps are all idle wastes the entire reservation — neither case shows up when analyzing sites one by one.

| Situation on the plan | Finding raised | Recommended action |
| --- | --- | --- |
| Paid plan with 0 hosted apps | Confirmed orphan, high confidence | Delete the plan (scaling down would still leave an unused reservation) |
| Plan with apps, but plan-wide average CPU below 10% over 7 days | Plan underutilization | Scale the plan down or consolidate apps into a smaller plan |
| Plan on Free, Shared, Consumption, or Flex Consumption tier | Skipped | No fixed reservation to save |

> **The app count is always confirmed independently.** The `numberOfSites` field returned by the Azure plans listing is known to be stale or read zero even when the plan has apps deployed. So before declaring a plan an orphan, the report queries the actual list of apps bound to the plan (the same source the Azure Portal uses). If that confirmation cannot be made (for example, missing permission), the finding is **dropped** — it is never reported based on a counter that could be wrong.

```bash
cost-analyzer detect --resource-type app-service-plan
```

#### Reconciliation against the actual invoice

Idle detection uses utilization and list prices, which are a **projection**. Reconciliation uses observed historical Cost Management costs, which can be updated later:

| Cost evidence | What the report does |
| --- | --- |
| Positive cost observed for every billing unit in the latest complete month | Caps the estimate at the observed historical cost; this does not confirm future savings |
| Missing, zero, residual or negative adjusted cost | Keeps the estimate **unconfirmed**, without assuming the resource is free or billing stopped |
| Resource query unavailable or its currency differs from the summary | Excludes the ledger from reconciliation and reports partial coverage |

When the resource query has no rows, it cannot confirm a currency: `queryResourceCosts` returns `currency: null`. Only in that case, export uses the currency confirmed by the same subscription's summary. Rows without `ResourceId` are not attributed to resources, but their observed currency is still checked; mismatched currencies are neither converted nor overwritten. This return type change affects direct service integrations.

#### Documented basis for every recommendation

A plausible suggestion can simply be wrong for a service billing model. Every recommendation carries the billing model, why the action reduces the bill, and a link to official Microsoft documentation.

The clearest example is **App Service**: scheduling a shutdown outside business hours **saves nothing**. The documentation states that plans keep incurring charges because they continue to reserve the configured VM instances ([Delete an App Service plan](https://learn.microsoft.com/azure/app-service/app-service-plan-manage#delete-an-app-service-plan)). Real savings come from scaling the plan down, consolidating apps, or moving to the Free tier — and that is what the remediation script does, acting on the App Service Plan rather than on the site.

| Service | Recommended action | Rejected action |
| --- | --- | --- |
| Running Virtual Machines | Resize down | — |
| Deallocated Virtual Machines | Remove the VM and its retained disks | Stop it (compute is no longer billed) |
| Managed Disks | Delete the disk | Detach it (billing follows provisioned size) |
| Public IP | Delete the address | Dissociate it (billed for existing) |
| App Service | Scale the plan down or consolidate | Schedule a shutdown (the plan stays reserved) |
| Azure SQL | Lower the tier or adopt Serverless | — |
| Storage | Move to Cool/Archive tiers | — |

#### Well-Architected Framework scorecard

The report presents eight heuristic controls inspired by the **Cost Optimization** pillar; they do not replace the official Well-Architected Framework assessment. A 0 to 100 score and grade are assigned only when every control has sufficient evidence. Detector failures, incompatible billing periods, or missing evidence leave controls and the score **not evaluated**; an absence of findings alone does not establish coverage or efficiency. JSON uses `null` for unevaluated `score` and `grade`.

#### Cost of inaction

With `--compare`, findings observed again receive a retrospective estimate and a 12-month projection. These do not prove avoidable spend, and findings not observed again are not considered resolved.

```bash
cost-analyzer export --period 1 --output ./report-september.html --compare ./report-august.html
```

#### FinOps Decision Engine

Not every technical recommendation can be executed without review, and not every estimated saving carries the same certainty. The Decision Engine cross-references each recommendation with its evidence and classifies it into one of four categories, so the executive side knows exactly what can be applied today versus what needs human validation first:

| Category | Meaning |
| --- | --- |
| Executable now | Low-risk technical triage with a cost-backed estimate or a high-confidence configuration finding; still requires contract, dependency and approval validation |
| Validate first | High risk, or the action depends on confirmation from the team owning the resource |
| Investigate | Low confidence or heuristic basis — the evidence is not strong enough to decide alone |
| Historical only | The resource has already stopped incurring cost; there is no future saving to capture, only the record of past waste |

Estimates are split into **backed by observed cost**, **probable** (list price), and **unconfirmed** (no invoice backing). For compatibility the JSON retains `confirmada`; it does not confirm future payment reduction.

#### Cash Capture Plan — savings without illusions

The report separates the **gross estimate** from a **conditional ceiling without overlaps**, explaining why a change might not reduce payment. No new command is needed:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "./azure-cost-report.html"
```

| Situation | Result |
| --- | --- |
| Two sites and their App Service Plan all recommended for optimization | Uses Azure's `serverFarmId` to identify shared billing; retains only one alternative in the total |
| Deallocated VM with billed disks | Looks up linked disk IDs, not the VM's historical compute cost |
| SQL database with an identified pool | Uses `elasticPoolId`; without a confirmed relationship it does not assume shrinking a database releases shared capacity |
| Migration or access-tier change | Requires checking destination costs, transactions, retrieval, early deletion and residual charges before claiming net benefit |
| Reservation or Savings Plan | Exposes the required contract validation; does not assume lower consumption reduces a continuing commitment |

Each action includes billing units, overlapping recommendations, blockers, capture conditions and verification criteria. Overlaps are grouped **transitively**, keeping the largest cost-backed alternative in each group instead of summing actions on the same capacity. This is conservative selection, not portfolio optimization.

The retained amount is capped at billing-unit cost for the latest closed month with a seven-day update buffer. That buffer does not guarantee a finalized invoice. Incomplete coverage, missing costs, negative adjustments, unsupported models and conflicting currencies on shared units remain **unquantified**. Different currencies are displayed separately.

**First-stage limits:** reservation/Savings Plan coverage, utilization and expiry are not queried; destination capacity and execution costs are not automatically priced. The plan therefore does not quantify confirmed cash reduction or released contracted capacity, and does not select actions to achieve a financial target. The live dashboard exposes conditions and gaps; closed-month reconciliation uses the exported report. `--compare` also avoids counting observed reductions on shared billing units twice; its measurement remains a cost variation, not causal proof or net migration benefit.

#### Aging & Ownerless Resources

Idle time is not the only FinOps risk: a resource can be in full use, billing real cost every month, and still be a governance risk if nobody can be reached before deleting it, renewing a certificate, or reacting to an incident. This analysis uses **Azure Resource Graph** to confirm the real creation date of every resource — never an estimate — and cross-references it with real billed cost (Cost Management) and the absence of any owner tag (`owner`, `dono`, `responsavel`, and other common variations). A finding is only reported when all three criteria hold at once:

- Confirmed age over 180 days (never assumed when Resource Graph does not return a creation date)
- Non-zero real billed cost in the analyzed period
- No owner tag present on the resource

The report shows the number of resources with confirmed age versus the total inspected, the monthly cost at risk, and whether the resource also appears in the idle list — making clear that "aging and ownerless" is a governance risk dimension independent from "idle".

#### Forgotten Non-Production Environments Detector

A common and costly problem in many environments: dev/test/staging machines and services that nobody uses anymore but keep getting billed month after month. Detection matches the resource name or an environment tag (`environment`, `env`, `ambiente`, `stage`, and other common PT/EN variations) against a conservative list of known non-production patterns (`dev`, `test`, `hml`, `homolog`, `staging`, `qa`, `lab`, `poc`, `demo`, `sandbox`, `temp`, `old`, `legacy`, `backup`) and only reports a resource when its age is confirmed via Azure Resource Graph (never estimated) **and** its real billed cost is greater than zero. A freshly created test resource, or a non-production environment that no longer costs anything, never shows up here.

#### Cost Anomalies with Root Cause

Trend analysis already flagged when a month fell outside the statistical pattern of the series (standard deviation), but it did not say why. Now, for every anomalous month, the report reuses the same cost breakdown by service and resource group already fetched from Cost Management — with no extra Azure call — and shows which service or resource group was mostly responsible for the deviation, including the excess amount and the share of the total deviation it represents.

#### Tag Governance Report

This analysis measures owner, environment, and cost-center tags on **resources observed by the detectors**, including non-idle resources. It is not a full subscription inventory: unsupported types and collection failures may be missing. The ranking separates resource groups by subscription; when a subscription cannot be identified, resources are not grouped as if they shared the same scope. `--owner-tags` also configures owner keys for governance and maturity; empty values do not count as populated tags.

#### Costs by current tags

When detectors find application, customer, or project tags (`app`, `customer`, `project`, and common variations), the report joins **current tags** to resource-cost rows from the latest closed queried month. This is neither cost per business unit nor historical tag attribution: tags may have changed since billing. Use `--business-metrics` for cost per outcome using historical tags.

The inventory is partial and the resource query excludes charges without a `ResourceId`. The report separates costs with IDs outside the inventory, conflicting tags, and resources without a cost row for the month; a missing row **does not prove zero cost**. Failed queries leave coverage partial. Negative adjustments are retained; negative tagged amounts prevent potentially misleading percentage shares. Values use floating-point numbers and are rounded for display; they are not an accounting reconciliation. In JSON, unobserved cost or share is `null`; only the top 15 groups are shown, while totals cover all observed groups.

#### Cost Efficiency per Business Outcome

Infrastructure cost is meaningful when compared with what the business delivered. With `--business-metrics`, the report joins monthly orders, requests, active customers, or another customer-supplied unit to actual costs historically grouped by **Cost Management** ([query API and tag dimensions](https://learn.microsoft.com/en-us/rest/api/cost-management/query/usage?view=rest-cost-management-2023-11-01)) using the tag and value present in billing data — not today's resource tags applied retroactively.

Create a CSV with one row per month, business unit and metric:

```csv
period,tag_key,tag_value,unit,quantity
2026-07,app,checkout,orders,9000
2026-08,app,checkout,orders,10000
2026-09,app,checkout,orders,12000
2026-10,app,checkout,orders,13000
2026-07,app,billing,invoices,4600
2026-08,app,billing,invoices,4500
2026-09,app,billing,invoices,4400
2026-10,app,billing,invoices,4700
```

Run the same `export` with the metrics file. `--period 4` keeps two closed months available even when running within the conservative seven-day billing window:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 4 \
  --business-metrics "./business-metrics.csv" \
  --output "./azure-cost-report.html"
```

The new panel shows cost per order/unit, bill growth versus business-volume growth, and an **efficiency gap**: how much current-month cost exceeded the previous month's unit-cost baseline at the current volume. This is a signal to investigate, **not** a savings promise or proof of causality. Unclosed months, missing tag costs, zero volume, negative net amounts and mixed currencies remain explicit instead of becoming invalid ratios or comparisons.

The CSV must contain exactly `period` (`YYYY-MM`), `tag_key`, `tag_value`, `unit`, and `quantity`; `quantity` must be a non-negative number and each month/tag/unit combination must be unique. Tag values are matched exactly; business volume must cover the same subscriptions and cost scope being analyzed. The `--period` window must include two consecutive closed months; the CLI rejects shorter windows instead of generating a report without a comparison. One additional Cost Management query is made per distinct tag key and subscription; cost-read access is required across all subscriptions in the report. Comparisons use `PreTaxCost` and only calculate unit costs for conservatively closed months with a seven-day buffer; taxes, currency conversion and the source of business volume are not inferred. Without `--business-metrics`, the existing command and report are unchanged.

#### FinOps Initiative Ledger

To follow an optimization after it is applied, record the change in a JSON manifest. The ledger compares the declared billing units before and after the change, includes any cost that appeared at the destination, and normalizes the total by the operational volume already supplied through `--business-metrics`:

```json
{
  "initiatives": [
    {
      "id": "resize-checkout",
      "appliedMonth": "2026-07",
      "description": "Move workload to right-sized capacity",
      "recommendationId": "rec-42",
      "sourceResourceIds": [
        "/subscriptions/<subscription-id>/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachines/vm-old"
      ],
      "destinationResourceIds": [
        "/subscriptions/<subscription-id>/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachines/vm-new"
      ],
      "tagKey": "app",
      "tagValue": "checkout",
      "unit": "orders"
    }
  ]
}
```

Run `export` with the same monthly business data and the manifest. The analysis queries monthly per-resource costs for the referenced subscriptions:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 6 \
  --business-metrics "./business-metrics.csv" \
  --initiatives "./finops-initiatives.json" \
  --output "./azure-cost-report.html"
```

The panel shows cost and volume before/after, cost-per-unit change, source reduction, destination increase, and net reduction across the declared units. `appliedMonth` is excluded from the comparison: the baseline is the last closed month before it, and the measurement uses the latest closed month after it. Use full billing resource IDs and include every source/destination unit; the report does not infer dependencies or indirect costs. Every unit requires a cost row in each compared month; missing rows, even for newly created or retired resources, make the comparison inconclusive. If coverage, currency, volume, or baseline evidence is insufficient, the initiative remains explicitly unmeasured. An improvement observed afterward is observational evidence — seasonality and other changes may influence it — not proof of causality or guaranteed payment reduction.

The panel also includes **Evidence Integrity**: explicit counts of comparable and inconclusive initiatives, business-metric states, and monthly Cost Management coverage by subscription. Expand the details to see which period or scope is missing. These are evidence counts, not a synthetic confidence score; “month covered” confirms the entire closed month was queried for the scope, not that a resource incurred a charge.

#### FinOps Maturity Score

A single 0 to 100 score (with an A to E grade) that summarizes, with fixed and documented weights, four dimensions already validated elsewhere in the report — no new number is created, only a transparent weighted average:

If any dimension or WAF control lacks sufficient evidence, maturity is **not evaluated**. The indicator describes only the observed inventory, not the maturity of the entire environment.

| Dimension | Weight | What it measures |
| --- | --- | --- |
| Cost optimization (WAF) | 35% | Well-Architected Framework scorecard score |
| Owner tagging | 25% | Percentage of resources with an owner tag, from the Governance Report |
| Environment/cost-center tagging | 20% | Combined coverage of `environment` and `costCenter`, from the Governance Report |
| Aging/forgotten resource control | 20% | Share of the inspected inventory that shows up as aging/ownerless or as a forgotten non-production environment |

#### Safe remediation playbooks

Every remediation plan already included pre-checks, apply commands, rollback, and equivalent Terraform/Bicep IaC. It now also includes, for every action — not just high-risk ones — an **impact analysis** (what changes on the resource and on anything that depends on it), a **success criterion** (what confirms the action worked, including the reminder that savings are only confirmed on the next invoice), and a **"when not to run"** rule (e.g. no recent backup, no explicit confirmation from the owning team, or outside a maintenance window for destructive actions).

## Roadmap

Planned differentiators:

**Current state:** auditable FOCUS investigations, conservative reconciliation, a dashboard with optional protected remote binding, shared caching, validated price and effective-date selection, FOCUS commitment coverage, and updated compatible dependencies are implemented. Some improvements still await integration of PR #110 and validation with a real Azure subscription.

**Recommended next milestone:** complete inventory through Azure Resource Graph, continuous historical collection, and Microsoft Entra ID/RBAC authentication. Then add live reservation/Savings Plan coverage, a what-if simulator, and queued operational exports.

### Platform and architecture
- [ ] **Microsoft Entra ID/OIDC and RBAC** — corporate sign-in, subscription-level roles, tenant segregation, and audit trails
- [ ] **Multi-tenant dashboard** — one workspace for multiple tenants, suitable for CSP/MSP and enterprise account structures
- [ ] **Distributed cache and cluster-safe execution** — Redis/Cache shared state, concurrent jobs, and multi-replica deployment
- [ ] **Versioned API and OpenAPI** — stable contracts, SDKs, webhooks, and CI/CD integrations
- [ ] **Queue-based architecture** — background collection and exports, circuit breakers, retries, and tenant quotas

### Data and collection
- [ ] **Continuous collection and historical snapshots** — scheduled runs, configurable retention, and repeatable trend analysis
- [ ] **Complete Azure Resource Graph inventory** — broader coverage than current detectors, with partial permissions and relationships explicit
- [ ] **Azure Change History and Policy** — creation/change/compliance context to improve causal and governance analysis
- [ ] **Kubernetes and Databricks coverage** — correlate clusters, namespaces, pools, jobs, and underlying Azure resources
- [ ] **Live commitment reporting** — Reservation/Savings Plan utilization and coverage, expiration, terms, and effectively realized cash release
- [ ] **Marketplace and EA/CSP contract coverage** — separate discounts, credits, purchases, and negotiated terms with real context

### Planning and execution
- [ ] **What-if simulator** — resize, shutdown, migration, Spot, commitment, and region scenarios using conservative/base/aggressive cases
- [ ] **Sensitivity analysis and payback** — result ranges, visible assumptions, and target capacity
- [ ] **Residual and execution costs** — migration, traffic, backup, data egress, licenses, and charges that remain after an action
- [ ] **Cost-in-Pull-Request GitHub Action** — estimate IaC cost impact before merge
- [ ] **Scheduled Teams and Slack digest** — periodic summaries with history, anomalies, and pending actions
- [ ] **MCP Server** — tools for AI agents such as "why did my cost increase?", with local installation and access control

### Experience and data platform
- [ ] **Modern drill-down dashboard** — persistent filters, comparisons, saved views, Excel/PDF export, and global search
- [ ] **Optional Parquet/SQLite/warehouse storage** — efficient historical queries without keeping all evidence in memory
- [ ] **Streaming FOCUS and external evidence** — larger-volume processing with configurable limits and incremental storage
- [ ] **Mobile reports and alerts** — push/email/Teams notifications for anomalies, incomplete coverage, and thresholds

### Operations, observability, and security
- [ ] **OpenTelemetry** — distributed metrics, tracing, and tenant/subscription operation log correlation
- [ ] **Advanced health/readiness** — Azure dependencies, QPU quota, cache, queue, and file capacity
- [ ] **Secret vault and credential protection** — Key Vault, Managed Identity, and rotation
- [ ] **Software supply chain** — SBOM, artifact signing, provenance, and blocking dependency policies
- [ ] **Container/SAST/DAST and formal audit** — continuous scanning, penetration testing, and compliance evidence
- [ ] **No-write mode** — confirmations, mandatory pre-checks, and full audit history for every remediation

## Dashboard screenshot

_Placeholder: add a screenshot of your connected frontend here._

## Architecture

```text
+-------------------+       +-----------------------+
| cost-analyzer CLI |------>| Service Layer         |
| oclif dispatcher  |       | - AzureClientService  |
+-------------------+       | - CostAnalyzerService |
         |                  | - ResourceDetector    |
         |                  | - OptimizerService    |
         v                  +-----------+-----------+
+-------------------+                   |
| Express Dashboard |-------------------+
| /api + static UI  |                   |
+-------------------+                   v
                                 +-------------+
                                 | Azure APIs  |
                                 +-------------+
```

## Development

```bash
npm install
npm run lint
npm run test:coverage
npm run build
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow, testing expectations, and pull request guidance.
