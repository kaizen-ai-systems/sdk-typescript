# @kaizen-ai-systems/sdk

Official TypeScript/JavaScript SDK for [Kaizen AI Systems](https://www.kaizenaisystems.com).

## Installation

```bash
npm install @kaizen-ai-systems/sdk
```

`@kaizen-ai-systems/sdk` is published on npm and runs on Node.js 18 or later.
The source is open under the MIT license in the public
[`kaizen-ai-systems/sdk-typescript`](https://github.com/kaizen-ai-systems/sdk-typescript)
repository.

To build from source instead, use Node.js 20.19+ on the 20.x line or
Node.js 22.12+ (recommended), as specified by Vite in `package-lock.json`:

```bash
git clone https://github.com/kaizen-ai-systems/sdk-typescript.git
cd sdk-typescript
npm ci --ignore-scripts
npm run build          # writes dist/ (CommonJS, ESM and type declarations)

cd /path/to/your-app
npm install /path/to/sdk-typescript
```

Rebuild with `npm run build` after pulling SDK changes. Either way, the package
is imported as `@kaizen-ai-systems/sdk`.

## Examples

[Setup and run instructions](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/README.md) cover API keys, expected output and optional writes.
For database examples, use an internet-reachable, read-only PostgreSQL or MySQL connection such as Neon, Supabase or RDS. Hosted Kaizen rejects `localhost` and `127.0.0.1`.

- [Orders Sample](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/orders-sample.ts) asks a first question without your own database.
- [Routing savings audit](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/routing-savings-audit.ts) compares spend and estimated savings.
- [Confirmed meanings](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/confirmed-meanings.ts) previews an inline dictionary before you opt in.
- [Embedded Kai](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/embedded-multitenant-nextjs.ts) scopes a backend route to one tenant.
- [SQL quickstart](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/quickstart.ts) generates SQL without executing it.

## Quick Start

```typescript
import { createClient } from "@kaizen-ai-systems/sdk";

const kaizen = createClient({ apiKey: process.env.KAIZEN_API_KEY! });

// Akuma: Natural Language → SQL
const { sql, rows } = await kaizen.akuma.query({
  dialect: "postgres",
  prompt: "Top 10 customers by MRR last month",
  mode: "sql-and-results",
  sourceId: process.env.KAIZEN_SOURCE_ID!, // a connected data source
  guardrails: { readOnly: true }
});

// Enzan: spend per model
const spend = await kaizen.enzan.costsByModel({ window: "7d" });

// Sōzō: Synthetic Data
const data = await kaizen.sozo.generate({
  schemaName: "saas_customers_v1",
  records: 1000,
  seed: 42
});
```

The package also exports `akuma`, `enzan` and `sozo` bound to a default client
with no API key; call `setApiKey(...)` (and optionally `setBaseUrl(...)`) before
using them. The TypeScript SDK does not read `KAIZEN_API_KEY` by itself. The
examples below use `kaizen` from `createClient`.

## Akuma (NL→SQL)

Persisted source APIs (`setSchema`, `listSources`, `createSource`, `syncSource`, `deleteSource`) require a dashboard-created DB-backed API key. Demo keys remain schema-less.

```typescript
const akuma = kaizen.akuma;

// Generate SQL from natural language
const { sql, rows, explanation } = await akuma.query({
  dialect: "postgres",  // postgres, mysql, snowflake, bigquery
  prompt: "Show revenue by month for 2024",
  mode: "sql-and-results",  // sql-only, sql-and-results, explain
  sourceId: "src_123",  // sql-and-results executes on a connected source
  guardrails: {
    readOnly: true,
    allowTables: ["orders", "customers"],
    denyColumns: ["ssn", "password"],
    maxRows: 1000
  }
});

// Explain a SQL query
const explained = await akuma.explain("SELECT * FROM users WHERE active = true");
console.log(explained.explanation);

// Set schema context (optional but recommended for accuracy)
await akuma.setSchema({
  name: "Warehouse Manual Schema",
  dialect: "postgres",
  version: "2026-02-17",
  tables: [
    {
      name: "orders",
      description: "Customer orders",
      columns: [
        { name: "id", type: "uuid" },
        { name: "customer_id", type: "uuid" },
        { name: "total_amount", type: "numeric" }
      ],
      primaryKey: ["id"]
    }
  ]
});

// Route a query through a persisted source
await akuma.query({
  dialect: "postgres",
  prompt: "Show revenue by month for 2024",
  sourceId: "src_123",
});

// Manage persisted sources (Postgres/MySQL live sync)
const created = await akuma.createSource({
  name: "Warehouse",
  dialect: "postgres",
  targetSchemas: ["public"],
  connectionString: process.env.WAREHOUSE_URL!,
});
const createdSourceId = created.sourceId; // create always returns the new source's id
if (!createdSourceId) throw new Error("createSource returned no sourceId");

const { sources } = await akuma.listSources();
for (const source of sources) console.log(source.id, source.name, source.status);
await akuma.syncSource(createdSourceId);

// Delete only the source you created, by its returned id. Deleting a source
// also removes its confirmed meanings, so never delete by list position.
await akuma.deleteSource(createdSourceId);
```

`query` calls the legacy `POST /v1/akuma/query` endpoint. Use
`queryInteractive` (`POST /v1/akuma/queries/interactive`) for clarifications,
provenance and Kai confirmed meanings, and branch on `status`: `completed`,
`needs_clarification` (answer with `consumeClarification`), `rejected`, or
`abstained`. Treat any other status as not completed.

### Tenant scoping and unanswered questions

Use a database-backed owner key on your backend with tenant scoping enabled.
This example assumes a PostgreSQL source with a text `org_id` column. Connected
and manual PostgreSQL sources support policies, and so do manual MySQL sources,
which also cover MariaDB. A connected MySQL source does not. Set the policy
once. Replacing or deleting it invalidates outstanding tokens. Mint a token for
the authenticated organization when starting its session.

```typescript
const sourceId = "your-source-uuid";
await akuma.upsertTenantPolicy(sourceId, {
  mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text",
});

const issued = await akuma.mintTenantToken(sourceId, { tenantValue: "org_a" });
const report = await akuma.listUnansweredQuestions(sourceId, { scope: "scoped" });
console.log(issued.expiresAt, report.totalUnanswered);
```

Use `getTenantPolicy` to read the policy and `deleteTenantPolicy` to remove it.
Pass `issued.token` (a `kzt_v1.` token) as `KAIZEN_API_KEY` to the tenant's MCP
process. It exposes only `akuma.query_interactive`. Completed queries can
include a `tenantScope` receipt. Present no answer for `abstained`. The owner
report withholds sample prompts for groups containing tenant events.

### Run Kai behind your VPC

Register a manual source with `kai schema export`, using `--dialect postgres`,
`--dialect mysql` or `--dialect mariadb`, and apply the tenant policy above. Use
the authenticated session's tenant ID to mint a token and create a tenant-scoped
Akuma client (`kai`). Pass its original reply directly to the runner. Never
accept SQL or a receipt from the browser.

```typescript
const reply = await kai.queryInteractive({ dialect: "postgres", prompt, mode: "sql-only" });
const rows = await kai.executeVerified(reply, vpcPool, {
  tenantId: sessionTenantId, timeoutMs: 5000, rlsSetting: "app.current_tenant",
});
```

Pass a pg pool, an idle query client, or a callback that gives the runner a
single idle client for the entire transaction. The runner releases clients
it acquires from a pool. Your callback owns any connection it supplies.

The runner requires completed SQL with a verified tenant receipt. It runs
locally in a read-only transaction with a five-second default statement
timeout. Omit the optional RLS setting unless your policies use it. The
tenant ID must match the session that obtained the reply. The receipt
contains no tenant value for the SDK to compare.

The runner refuses SQL with any semicolon except one at the end, even inside
a quoted string, and results with duplicate column names. If the receipt
reports `rlsArmed`, the RLS setting is required. If a rollback fails, the
original error carries the cause as `rollbackError`.

**MySQL and MariaDB.** Send `dialect: "mysql"` for both. Pass a
`mysql2/promise` pool or connection, or a callback. The SDK refuses mysql2's
callback API, `multipleStatements: true` and a custom `queryFormat`. The reply's
checker (`sql_parser_mysql`) selects the runner, so there is no dialect option.
Requires MySQL 8.0+ or MariaDB 10.6+.

- Neither server has row-level security, so an RLS setting is refused. The
  isolation comes from Kaizen's proof of the SQL. Export the schema again after
  you change a tenant column or replace a table with a view.
- Text tenant values match byte for byte (`CAST('org_a' AS BINARY)`), so
  `ORG_A` is another tenant. Text holds 1–128 ASCII letters, digits or `_.:@+-`,
  UUIDs must be lowercase and integers positive.
- The connection must be idle. An open transaction is refused and left as it
  was. The runner restores the session's own query timeout afterwards. If it
  cannot, it calls `destroy()` on the connection.
- The runner refuses the SQL modes `ORACLE`, `PIPES_AS_CONCAT` and
  `HIGH_NOT_PRECEDENCE`, which change what the checked SQL means.
- The statement timeout is `max_execution_time` or `max_statement_time`, and a
  stricter one already on the session wins. MariaDB can exceed it while
  planning a query, so keep a deadline of your own too.
- Use a login that can only read, and no temporary table that hides an exported
  one.

```typescript
import mysql from "mysql2/promise";

const pool = mysql.createPool({ uri: process.env.MYSQL_READONLY_URL });
const reply = await kai.queryInteractive({ dialect: "mysql", prompt, mode: "sql-only" });
const rows = await kai.executeVerified(reply, pool, { tenantId: sessionTenantId });
```

A `BIGINT` too large for a JavaScript number is returned as a string.

### Embedded Multi-Tenant Kai (End-to-End)

[`examples/embedded-multitenant-nextjs.ts`](https://github.com/kaizen-ai-systems/sdk-typescript/blob/main/examples/embedded-multitenant-nextjs.ts)
is a complete backend route for a multi-tenant app. It takes the tenant from
your server-side session, mints a five-minute `kzt_v1.` token for that tenant
and queries with a client that holds only that token. It handles `completed`,
`abstained`, `needs_clarification` and `rejected`, and returns an answer only
for `completed` with a verified `tenantScope` receipt. It is written for the
Next.js App Router and Node.js 20+ Web Fetch handlers. Remix and Cloudflare
Workers need their framework adapter and env bindings.

### Kai v1: confirmed meanings (PostgreSQL and MySQL 8.0.17+)

Kai lets a source owner confirm what a coded column means using a lookup table
or an inline dictionary. The routes are off unless the Kaizen API has confirmed
meanings enabled (otherwise they return 404) and require a dashboard-created
DB-backed API key. Use a live PostgreSQL or MySQL 8.0.17+ source with full admission
and at most 100 tables. For MySQL, use InnoDB base tables and supply database
names in the schema fields in place of the example's `public`. A lookup can have up to 250 rows in the checked scope, including
rows with a null code or label. Without a scope, the whole table counts.

For an inline Check, set `kind` to `"inline_dictionary"` and supply `codeToMeaning`
with 1–100 string pairs. Omit the lookup and scope fields. Every non-null
source code must be covered. Review unused codes in the preview before confirming.

```typescript
import { randomUUID } from "node:crypto";
import { isAkumaCheckDataCompatible, isAkumaCheckRefused } from "@kaizen-ai-systems/sdk";

const sourceId = "your-source-uuid";

// 1. Check the decode against live data (read-only; nothing is confirmed yet).
const check = await akuma.checkConfirmedDecode(sourceId, {
  sourceSchema: "public", sourceTable: "orders", sourceColumn: "status_code",
  lookupSchema: "public", lookupTable: "order_statuses",
  codeColumn: "code", labelColumn: "label",
});

if (isAkumaCheckDataCompatible(check)) {
  // 2. Show the source owner the preview AND every warning. DataCompatible is
  //    not approval: warnings can report competing meanings for this column.
  console.log(check.preview.codeToMeaning);
  for (const warning of check.warnings) {
    console.log(warning.code, warning.alternateLabelColumns, warning.competingScopeCount);
  }

  // 3. Confirm only on the owner's explicit sign-off after that review, within
  //    15 minutes of the Check.
  const ownerApproved: boolean = false; // set from the owner's decision, never from the verdict
  if (ownerApproved) {
    // Generate ONE key for this approved confirmation, before the first
    // attempt. Every retry resends this same key with the identical request;
    // a new confirmation gets a fresh key.
    const idempotencyKey = randomUUID();
    const { confirmedDecode } = await akuma.confirmConfirmedDecode(sourceId, {
      verificationId: check.verificationId,
      expectedActiveVersion: check.expectedActiveVersion,
      idempotencyKey,
    });
    console.log(confirmedDecode.id, confirmedDecode.version);
  }
} else if (isAkumaCheckRefused(check)) {
  console.log(check.verdict, check.reason, check.failedCheck); // nothing was staged
}

// 4. Interactive sql-and-results answers can now use confirmed meanings.
const answer = await akuma.queryInteractive({
  dialect: "postgres", prompt: "Orders by status last month",
  mode: "sql-and-results", sourceId,
});
if (answer.status === "completed") console.log(answer.result?.rows, answer.confirmedSemantics);
else if (answer.status === "abstained") console.log("No answer", answer.driftedSemantics);
else if (answer.status === "needs_clarification") console.log(answer.clarification?.question);
else if (answer.status === "rejected") console.log("Question rejected.");
else console.log("Unknown status. No answer shown.");

// List the source's active and drifted confirmed meanings.
const { active, drifted } = await akuma.listConfirmedDecodes(sourceId);
for (const decode of active) console.log(decode.id, decode.version, decode.target.sourceColumn);
for (const drift of drifted) console.log(drift.id, drift.reason);
```

`DataCompatible` means the mapping fits the live data; it does not mean
the meaning is the right one. Its `warnings` can name other label columns that
also decode the column and count competing scopes (`rival_scan_passing`), or
report that the competing-meaning scan did not finish (`rival_scan_incomplete`,
`rival_scan_policy_skipped`). Show the owner the preview and every warning, and
call `confirmConfirmedDecode` only on their explicit approval.

Generate one `idempotencyKey` per approved confirmation, before the first
attempt. Reuse the same key and an identical request body on every retry of
that confirmation (a same-key, same-body replay returns the original
confirmation with `replayed` set); generate a fresh key for each new
confirmation.

To revoke, target one decode the owner selected. Revocation ends that version
and scrubs its stored values; to use the meaning again, run Check and Confirm
again.

```typescript
const decodeIdToRevoke = "decode-id-the-owner-selected";

const listing = await akuma.listConfirmedDecodes(sourceId);
const selected = listing.active.find((decode) => decode.id === decodeIdToRevoke);
if (selected) {
  await akuma.revokeConfirmedDecode(sourceId, selected.id, {
    expectedActiveVersion: selected.version,
  });
}
```

Narrow Check results with `isAkumaCheckDataCompatible` / `isAkumaCheckRefused`:
an unknown future verdict is returned but never confirmable. Route errors throw
`KaizenError`; read the server's `code` from `error.data` (for example
`verification_expired` or `version_conflict`), not from the error's own `code`.

## Enzan (GPU Cost)

```typescript
const enzan = kaizen.enzan;

// Get cost summary
const summary = await enzan.summary({
  window: "24h",  // 1h, 24h, 7d, 30d
  groupBy: ["project", "model"],
  filters: { projects: ["fraud-api"] }
});
console.log(summary.total.costUsd);

const byModel = await enzan.costsByModel({ window: "30d" });
for (const row of byModel.rows) {
  console.log(row.model, row.costUsd, row.categories?.map((c) => c.category));
}

const modelPricing = await enzan.listModelPricing();
for (const row of modelPricing) {
  console.log(row.provider, row.model, row.inputCostPer1KTokensUsd, row.outputCostPer1KTokensUsd);
}

// Get burn rate
const { burnRateUsdPerHour } = await enzan.burn();

// Register GPU resource
await enzan.registerResource({
  id: "gpu-001",
  provider: "aws",
  gpuType: "a100_80gb",
  gpuCount: 8,
  hourlyRate: 32.77,
  labels: { project: "ml-training" }
});

// Create alert
await enzan.createAlert({
  id: "alert-001",
  name: "High spend",
  type: "cost_threshold",
  threshold: 1000,
  window: "24h",
  enabled: true
});
```

### Live GPU offer search

`searchPricing` calls `POST /v1/enzan/pricing/search` and returns active live
GPU offers ranked deterministically by the server. Rates and cluster sizes are
per buyable instance; a `gpuType` ending in `-<count>x` is GPUs per instance.

```typescript
const search = await enzan.searchPricing({
  gpuTypes: ["h100"],        // a family matches every h100 shape
  minClusterSize: 2,         // buyable instances, not GPUs
  maxHourlyRate: 40,         // USD per instance-hour
  rankingMode: "cheapest",   // cheapest | cheapest_under_anchor | best_training_fit | best_alternative
  limit: 10,                 // 1-100; omitted means 20
});
console.log(search.freshness, search.sourceMix);
for (const offer of search.results) {
  console.log(offer.provider, offer.gpuType, offer.hourlyRateUSD, offer.freshness, offer.reasons);
}
```

`cheapest_under_anchor` requires `anchorRateUSD`, and `best_training_fit`
returns only training-ready offers.

## Sōzō (Synthetic Data)

```typescript
const sozo = kaizen.sozo;

// Generate with predefined schema
const data = await sozo.generate({
  schemaName: "saas_customers_v1",
  records: 10000
});

// Generate with custom schema
const custom = await sozo.generate({
  schema: {
    user_id: "uuid4",
    email: "email",
    company: "company",
    plan: "choice:free,pro,enterprise",
    mrr: "float:0-500",
    churned: "boolean:0.15"
  },
  records: 5000,
  correlations: { "plan:mrr": "positive" },
  seed: 42 // reproducible; seed: 0 is also an explicit seed
});

// Export formats
const csv = sozo.toCSV(custom);
const jsonl = sozo.toJSONL(custom);

// List schemas
const schemas = await sozo.listSchemas();
```

### Built-in `schemaName` values

| Name | Description |
| --- | --- |
| `saas_customers_v1` | SaaS accounts with plan, seats, MRR, and churn signals |
| `ecommerce_orders_v1` | Ecommerce orders with channel, status, totals, and timestamps |
| `users_v1` | Generic SaaS user directory with contact + lifecycle fields |

Call `sozo.listSchemas()` to read the full column definitions at runtime.

### Seeds

Pass `seed` to make a generation reproducible: the same seed, schema, records
and correlations return the same columns and rows. An explicit `seed: 0` is a
seed like any other. When `seed` is omitted, the server draws a fresh
`crypto/rand` seed on each request, so unseeded output is not reproducible.
Datetime values are relative to the request time, so a seeded datetime repeats
as the same offset into its window, not the same instant.

### Schema DSL

| Type | Example | Description |
|------|---------|-------------|
| `uuid4` | `"uuid4"` | UUID v4 |
| `email` | `"email"` | Random email |
| `name` | `"name"` | Person name |
| `company` | `"company"` | Company name |
| `choice` | `"choice:a,b,c"` or `"choice:a,b,c:0.5,0.3,0.2"` | Random choice, optionally weighted (one weight per value) |
| `float` | `"float:0-500"` | Float range |
| `int` | `"int:1-100"`, `"int:-10--1"` | Integer range (signed 64-bit bounds) |
| `boolean` | `"boolean:0.18"` | `true` with the given probability |
| `datetime` | `"datetime:past-2y"` | Within the past `N` days (`d`), 30-day months (`m`) or 365-day years (`y`) |
| `string` | `"string:10"` | Random string of length 0–4,096 |

The server enforces request limits (1–100,000 records, at most 256 columns and
64 correlations); invalid specs return HTTP 400. See `/docs` for the full list.

## Configuration

```typescript
import { createClient } from "@kaizen-ai-systems/sdk";

const client = createClient({
  apiKey: "your-api-key",
  baseUrl: "https://api.kaizenaisystems.com",
  timeout: 30000
});
```

## Error Handling

```typescript
import { KaizenError, KaizenAuthError, KaizenRateLimitError } from "@kaizen-ai-systems/sdk";

try {
  await kaizen.akuma.query({ dialect: "postgres", prompt: "Top 10 customers by MRR" });
} catch (e) {
  if (e instanceof KaizenAuthError) console.error("Invalid API key");
  if (e instanceof KaizenRateLimitError) console.error("Rate limited");
  if (e instanceof KaizenError) console.error(e.message, e.status);
}
```

## License

MIT © Kaizen AI Systems
