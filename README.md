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
A tenant token answers a clarification in another way, described below under
"Clarifications".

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
process. It exposes `akuma.query_interactive` and `akuma.verify_tenant_sql`.
Completed queries can include a `tenantScope` receipt. Present no answer for
`abstained`. The owner report withholds sample prompts for groups containing
tenant events.

### Tables with another tenant column

Set `tableScopes` when some tables name the tenant differently from the policy's
`tenantColumn`. Every table it names must also be in `allowedTables`. The server must
have table scopes turned on, and the source needs schema evidence for each allowed
table: sync a connected PostgreSQL source again, or upload a schema with
`keyEvidence: 1` and `facts` on its tables and columns.

```typescript
import type { AkumaTenantPolicyInput } from "@kaizen-ai-systems/sdk";

const policy: AkumaTenantPolicyInput = {
  mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text",
  allowedTables: ["public.orders", "public.ledger"],
  tableScopes: { "public.ledger": { tenantColumn: "owner_id" } },
};
await akuma.validateTenantPolicy(sourceId, policy);
await akuma.upsertTenantPolicy(sourceId, policy);
```

- `validateTenantPolicy` makes every check of `upsertTenantPolicy`
  and stores nothing, so tokens stay valid. Validation errors in a policy with
  `tableScopes` return HTTP 400 with `code: tenant_policy_invalid` and a `problems`
  list, which the error keeps in `data`. Other rejected requests, such as an
  invalid policy without `tableScopes`, unavailable table scopes or a policy that
  omits stored `tableScopes`, can return a different error or HTTP 409.
- An undefined `tableScopes` is left out of the request. When the stored policy has
  scopes, the API then returns HTTP 409 with `code:
  tenant_policy_table_scopes_required` and changes nothing. Send back what
  `getTenantPolicy` returned to keep them, or `{}` to remove them.
- `warnings` on a policy names the tables that the present schema no longer
  supports. Queries on them are refused, and the other tables keep working.
- `via` takes the tenant from a parent table:
  `{ via: { column: "order_id", parent: "public.orders", parentKey: "id" } }`.
  A server that does not accept `via` refuses the policy with the problem
  `table_scope_via_unavailable`. One that accepts no table scopes refuses every
  table scope with the problem `table_scopes_unavailable`.
  While a policy has a `via`, a query whose totals the source's keys do not prove
  returns the status `abstained` with the code `AKUMA_CODE_JOIN_FANOUT_UNPROVEN`.

### Safe updates, earlier versions and drafts

Pass the revision that you read, and a change that somebody else made in the meantime is
not overwritten. The API then returns HTTP 409 with `code: tenant_policy_conflict`:

```typescript
const current = await akuma.getTenantPolicy(sourceId);
await akuma.upsertTenantPolicy(
  sourceId,
  { ...current, allowedTables: [...current.allowedTables, "public.invoices"] },
  { expectedRevision: current.policyRevision },
);
```

Pass `expectedRevision: 0` for a source that has no policy yet. A server without this check
returns HTTP 400. Do not send the policy again without the revision.

The next methods need a server with policy history turned on, and return HTTP 404 without it.

```typescript
const { versions } = await akuma.listTenantPolicyVersions(sourceId);
const [live, earlier] = versions;
console.log((await akuma.diffTenantPolicyVersions(sourceId, "live", earlier.policyRevision)).changes);

const restored = await akuma.restoreTenantPolicyVersion(sourceId, earlier.policyRevision, {
  expectedPolicyRevision: live.policyRevision,
  expectedContractRevision: 0, // the source has no reporting contract
});
console.log(restored.policyRevision, restored.warnings);
```

- `setTenantPolicyDraft` stores a proposed policy without changing the live one. Read its
  `problems`, and make it live with `activateTenantPolicyDraft`.
- A restore and an activation save a policy with a new revision, so mint new tenant tokens.

### Try a tenant policy on your own checks

`replayPolicy` runs a list of SQL statements against a policy and says which ones would
verify. No SQL runs on any database, and nothing is stored. The server must have policy
replay turned on, and the client needs the source owner's key.

```typescript
const report = await akuma.replayPolicy(sourceId, {
  target: { kind: "candidate", policy },
  baseline: "live",
  cases: { kind: "inline", items: [
    {
      id: "own-orders", tenant: { tenantValue: "org_test" },
      sql: "SELECT o.id FROM public.orders o WHERE o.org_id = 'org_test' LIMIT 5",
      expect: { outcome: "verified" },
    },
    {
      id: "no-tenant-filter", tenant: { tenantValue: "org_test" },
      sql: "SELECT o.id FROM public.orders o LIMIT 5",
      expect: { outcome: "not_verified" },
    },
  ] },
});
if (report.summary.state !== "passed") {
  throw new Error(`${report.summary.failed} of ${report.summary.total} checks failed`);
}
```

- A returned report does not mean that the checks passed. Only the state `passed` does.
- `target: { kind: "live" }` checks the stored policy. `baseline: "live"` compares every
  check with the stored policy. A candidate keeps the source's reporting contract unless
  you set `reportingContract`, and `null` is none.
- The SQL is sent to Kaizen as it is, so use a test tenant and test values.
- By default the report repeats none of your SQL, names or ids, and `ordinal` is the
  position of a check. `detail: "full"` returns them too.
- `evaluatePolicyReplay` takes the dialect, the tables and the policy in the request
  instead of a source. `getPolicyReplayEngine` says which engine runs the checks.
- The target kinds `draft` (with `draftId`), `revision` and `restore_preview` (both with
  `policyRevision`) check a stored policy, when the server has policy history turned on.
- A report is not a receipt, and no runner accepts it. A check that passed does not
  authorize its SQL to run. That takes a proof from `verifyTenantSql`, and the hosted API
  does not support SQL verification yet.

A server with saved checks turned on can keep up to 200 of them with a source. The kind
`saved` then runs those that are enabled.

```typescript
await akuma.savePolicyTestCase(sourceId, {
  caseKey: "no-tenant-filter", origin: "manual", tenant: { tenantValue: "org_test" },
  sql: "SELECT o.id FROM public.orders o LIMIT 5",
  expect: { outcome: "not_verified" },
  testDataAttested: true,
});
const saved = await akuma.replayPolicy(sourceId, { target: { kind: "live" }, cases: { kind: "saved" } });
```

- Kaizen stores the SQL, the title, the tenant and the expectation as readable text. With
  `testDataAttested: true` you say that all of it is test data. Nothing is sent without it.
- A `caseKey` that is saved already is replaced. `listPolicyTestCases`, `getPolicyTestCase`,
  `updatePolicyTestCase`, `deletePolicyTestCase` and `deleteAllPolicyTestCases` do the rest.
- Without an enabled check the state is `empty`, not `passed`.

### Ask for one tenant

`kai.tenant(id).ask()` runs on your server and never in a browser, because the client holds
your API key and a database pool. One call mints a token for the tenant, asks the question,
checks the proof in the reply and runs the SQL on your own database in a read-only
transaction. It needs SDK 0.29.0, and a manual source with a `column_scope` tenant policy.
`kai ticket` of the Kai CLI creates both from a schema dump.

```ts
import { assertNever, createClient } from "@kaizen-ai-systems/sdk";
import { Pool } from "pg";

const kai = createClient({
  apiKey: process.env.KAIZEN_API_KEY!,
  sourceId: process.env.KAIZEN_SOURCE_ID!,
  dialect: "postgres",
  db: new Pool({ connectionString: process.env.DATABASE_REPLICA_URL }),
  timeoutMs: 5000,
  rlsSetting: "app.current_tenant", // optional, when using PostgreSQL RLS
});

// Read sessionTenantId from the signed-in session, never from the request.
export async function overdueInvoices(sessionTenantId: string) {
  const answer = await kai.tenant(sessionTenantId).ask(
    "Which of our open invoices are more than 30 days overdue? Show id, due date, and amount ordered by due date.",
  );
  switch (answer.status) {
    case "completed":
      return { status: answer.status, rows: answer.rows };
    case "needs_clarification":
    case "abstained":
    case "rejected":
      return { status: answer.status };
    default:
      return assertNever(answer);
  }
}
```

| Status | What happened |
| --- | --- |
| `completed` | The SQL ran. The result has `rows`, `rowCount`, `rowCap`, `truncation`, `truncated`, `sql` and `scopeSummary`, as described in the next section. |
| `abstained` | Kaizen could not prove the SQL for this tenant. Nothing ran. `hint` is a sentence for a developer, not for your user. |
| `rejected` | The API refused the question as it was sent. Nothing ran. `httpStatus`, `code` and `message` say why. |
| `needs_clarification` | Kai asks which meaning you want. Nothing ran. `await answer.answer(optionId)` sends the choice, as a second billed question. |

`needs_clarification` needs two things: your call passes `{ clarifications: "stateless" }` as
the second argument of `ask`, and the API you call has tenant clarifications turned on. When
they are not turned on, a call that asks for them is `rejected`.

`assertNever` makes a `switch` that misses a status fail to compile. `matchStatus` does the
same without a `switch`:

```typescript
import { matchStatus } from "@kaizen-ai-systems/sdk";

const text = matchStatus(answer, {
  completed: ({ rowCount }) => `${rowCount} rows`,
  needs_clarification: ({ question }) => question,
  abstained: () => "Kai cannot answer this for your account.",
  rejected: () => "Please ask in another way.",
});
```

- **What is sent.** Kaizen gets the question and the tenant ID. Its model provider gets both,
  with the name of the tenant column and the names and column types of the tables that the
  policy covers. The rows and your database credentials stay with you.
- **The pool.** `db` is a genuine `pg` `Pool`, or a genuine `mysql2/promise` pool for
  `dialect: "mysql"` and `"mariadb"`. Every call checks out its own connection. A client, a
  single connection, a pool cluster, a pool of another driver and a function are refused.
- **Two timeouts**, both in milliseconds. `timeoutMs` limits the statement on your database,
  5,000 by default. `timeout` limits each request to Kaizen, 30,000 by default.
- **Tokens** stay in the memory of the client. `tokenTtlSeconds` is their lifetime, from 60 to
  3,600 and 300 by default. `tokenCacheSize` is how many are kept, from 1 to
  10,000 and 1,000 by default. A token that the API refuses is replaced once.
- **Everything else throws.** That is a failed request, a reply without a complete proof or a
  redirect, which is not followed (both `INVALID_RESPONSE`), and an error of your own database,
  which is passed on unchanged.
  `TOKEN_MINT_BUSY` means that 256 mint requests of this client are still open, and
  `TOKEN_LIFETIME` that a token was too close to its end to be sent.
- `setApiKey` and `setBaseUrl` drop every token. A call that began before them throws
  `CLIENT_RECONFIGURED`, unless its SQL is already running. That SQL finishes.

`tenant()` does not support tokens with a time zone, so "today" is the day of your database
session. The other rules of a source's reporting contract still apply, but its declaration
that a column holds UTC has no effect without such a token. A `schema_per_tenant` policy,
more than 1,000 rows, signed receipts and follow-ups are not supported either. Use the
separate calls below for all of these.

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
it acquires from a pool. Your callback owns any connection it supplies. It must
return the rows the runner gives it, so change rows only after the runner
returns. If it catches the runner's error, the runner still throws that error.

The runner requires completed SQL with a verified tenant receipt. It runs
locally in a read-only transaction with a five-second default statement
timeout. Omit the optional RLS setting unless your policies use it. The
tenant ID must match the session that obtained the reply. The receipt
contains no tenant value for the SDK to compare.

The runner refuses SQL with any semicolon except one at the end, even inside
a quoted string, and results with duplicate column names. If the receipt
reports `rlsArmed`, the RLS setting is required. If a rollback fails, the
original error carries the cause as `rollbackError`.

**Row caps and truncation.** A reply returns at most `maxRows` rows, up to 1,000 unless you export. Use
`executeVerifiedResult` to learn whether the rows are complete. It takes the same
arguments as `executeVerified`.

```typescript
const reply = await kai.queryInteractive({
  dialect: "postgres", prompt, mode: "sql-only", execution: { rowProbe: true },
});
const { rows, rowCap, truncation, truncated } = await kai.executeVerifiedResult(
  reply, vpcPool, { tenantId: sessionTenantId },
);
```

| Truncation | Meaning |
| --- | --- |
| `none` | Every row was returned. |
| `exact` | More rows exist and were left out. Needs the row probe. |
| `possible` | The cap was reached. More rows may exist. |
| `limit_reached` | The query's own limit, below the cap, was reached. |
| `unknown` | The reply does not state its row cap, because it comes from an older server. |

The row probe is optional. It fetches one row past the cap, so the runner knows
when rows were left out. SDK 0.26.0 and older refuse a reply that uses it, so
upgrade every runner first. `executeVerified` returns only rows, so it throws
`KaizenResultTruncatedError` (`RESULT_TRUNCATED`) when more rows are known to exist.

**Scope summary.** A completed reply has a `scopeSummary`: which tables the SQL reads, which
of them are limited to the tenant, and the row limit. For simple queries it also lists
the filters, grouping and sorting. Its `detail` is `full`, `partial` or `minimal`, and
it says when something was left out. The API derives it from the SQL, not from a model.
Show it as plain text. Never treat it as markup or pass it to a model as instructions.

**Not on the hosted API yet.** The six sections below, from "Verify SQL you already have"
through "Tenant time zones (PostgreSQL)", describe capabilities unavailable at
`api.kaizenaisystems.com`. Ordinary verified replies of up to 1,000 rows can still use the
streaming runner. Check the [release notes](https://www.kaizenaisystems.com/releases) for
availability.

**Verify SQL you already have.** Mint the token with `allowSqlVerify: true`, then call
`verifyTenantSql` before every run. Kaizen proves the exact SQL again under the
current policy and the schema it has stored. It uses no model and does not run the SQL.

```typescript
const { token } = await akuma.mintTenantToken(sourceId, {
  tenantValue: sessionTenantId, allowSqlVerify: true,
});
const verifier = createClient({ apiKey: token }).akuma;
const proven = await verifier.verifyTenantSql({ sql: savedReport.sql, dialect: "postgres" });
if (proven.status !== "completed") throw new Error("This report cannot run.");
const { rows } = await verifier.executeVerifiedResult(proven, vpcPool, { tenantId: sessionTenantId });
```

The SQL must have its own plain row limit, no surrounding space and no final
semicolon. Do not run an `abstained` reply. Verification proves which rows a
statement can read. It is not permission to run SQL that an end user typed. Keep
a token with this capability on your server.

`kai.tenant(id).guard(sql)` makes these calls in one, with the client from "Ask for one
tenant". **Verification is not permission to run SQL that an end user typed.** The proof is
about which rows a statement can read, not about its cost, its timing or its errors. It is
also no defense when your application puts a statement together wrongly inside the tenant.

```typescript
// accountId comes from your own session code.
if (!Number.isSafeInteger(accountId)) throw new Error("Expected a whole number.");
const report = await kai.tenant(String(accountId)).guard(
  `SELECT o.id, o.total_cents FROM public.orders AS o WHERE o.account_id = ${accountId} ORDER BY o.id LIMIT 100`,
);
```

- Pass one complete `SELECT` that your application wrote, with a `LIMIT` of at most 1,000 as
  its last clause. The result has the statuses of `ask` without `needs_clarification`.
- Write the tenant's value into the SQL as a literal. There are no bind parameters. PostgreSQL
  accepts `'v'`, a bare integer or `'v'::uuid`. MySQL and MariaDB accept a bare integer, or
  `CAST('v' AS BINARY)` for a text or UUID column.
- Use fixed text and values that your code controls, such as names from an allowlist, numbers
  and dates. Keep free text out. A `;` inside the statement is refused, also in a quoted
  string, and so is a backslash on MySQL and MariaDB.
- `guard` sends the SQL to Kaizen and to no model. A server with verification turned off gives
  `VERIFY_NOT_ENABLED`.

Each refusal below is a `KaizenRateLimitError` with the seconds to wait in `retryAfter`:

| HTTP | `data.code` | Meaning |
| --- | --- | --- |
| 429 | `verify_daily_limit` | The daily verification allowance of the account is used up. It resets at 00:00 UTC |
| 429 | none | A limit per minute was reached |

**Export above 1,000 rows.** Mint the token with `exportMaxRows`, set `maxRows` and the
row probe, and run the reply with `executeVerifiedStream`. It gives the rows to your sink in batches.

```typescript
const { token } = await akuma.mintTenantToken(sourceId, {
  tenantValue: sessionTenantId, exportMaxRows: 50000,
});
const exporter = createClient({ apiKey: token }).akuma;
const reply = await exporter.queryInteractive({
  dialect: "postgres", prompt, mode: "sql-only", maxRows: 50000, execution: { rowProbe: true },
});
const { rowCount, truncation } = await exporter.executeVerifiedStream(
  reply, vpcPool, { tenantId: sessionTenantId },
  async (rows, signal) => { await writeRows(tempFile, rows, signal); },
);
```

- **When the runner fails, throw away the rows that your sink got.** Publish the file only after
  the runner has returned without an error.
- Export is off by default on the API. Upgrade every service that runs replies before you mint
  such a token, because older SDKs refuse the reply or read all of it into memory.
- To export the rest of a preview without a new question, send its SQL and receipt to
  `verifyTenantSql` with `rebound: { receipt }` and the new `maxRows`. That token also needs `allowSqlVerify`.
  A `LIMIT` that is part of the question, such as a "top 10", stays as it is (`row_bound_fixed`).
- PostgreSQL needs `pg` 8.21 or later without the native bindings: a `Pool`, a client from it or a `Client`. MySQL
  and MariaDB need `mysql2`. A callback executor is refused.
- A batch has 1,000 rows, or `batchRows` from 100 to 5,000. Memory follows the batch, so lower it for
  large rows. The whole run, with the time in your sink, may take 30 seconds, or `timeoutMs` up to
  five minutes.
- Pass a `signal` to cancel. A sink that blocks the event loop cannot be interrupted.
- Without an `ORDER BY`, a capped export has arbitrary rows. The export is one read-only
  transaction, which stays open for as long as your sink takes.

**Receipts.** Send `receipts: "signed"` with a query to get a signed `receipt`, valid for 24
hours. Kaizen does not store it, and only Kaizen can check it. The runner refuses a
reply that does not match its own receipt.

**Follow-ups.** To let a user refer to an earlier answer, keep its question and its
reply with a receipt, and send them back. The server must have follow-ups enabled.

```typescript
import { followUpFrom } from "@kaizen-ai-systems/sdk";

const question = "Show revenue last quarter";
const first = await kai.queryInteractive({
  dialect: "postgres", prompt: question, mode: "sql-only", receipts: "signed",
});
const second = await kai.queryInteractive({
  dialect: "postgres", prompt: "Now by month", mode: "sql-only", receipts: "signed",
  followUp: followUpFrom(first, question),
});
```

Kai checks the receipt, then writes and proves a complete new query. It never edits the
earlier one, and result rows are never sent. After a policy change the request fails with
HTTP 409 and `followup_receipt_stale`. Ask the whole question again. Each use of a receipt is
a new billed question.

**Clarifications.** A question can mean two or three things in your schema. Send
`clarifications: "stateless"` in `sql-only` mode to let Kai ask instead of guessing. The
server must have clarifications enabled.

```typescript
import { answerClarification, type AkumaInteractiveQueryRequest } from "@kaizen-ai-systems/sdk";

const request: AkumaInteractiveQueryRequest = {
  dialect: "postgres", prompt: "Show revenue last quarter", mode: "sql-only", clarifications: "stateless",
};
let reply = await kai.queryInteractive(request);
if (reply.status === "needs_clarification" && reply.clarification) {
  const { question, options } = reply.clarification;
  const optionId = await askUser(question, options); // your own UI
  reply = await kai.queryInteractive(answerClarification(request, reply, optionId));
}
```

Each option has a `ref` that names its table, column, value or measure, so you can show
your own name for it. Labels can contain names from your schema. Show them as plain text.
Kaizen keeps nothing between the two requests, so the answer repeats the whole original
request. A clarified answer is two billed questions, and a choice expires after 30 minutes.

**Tenant time zones (PostgreSQL).** A token minted with
`timezone: "America/Chicago"` makes "today" mean that zone's day, while the
server has the feature on. The query must declare that you will run the SQL in
that zone, and so must `verifyTenantSql`. Every runner then sets it for its
transaction, `executeVerifiedStream` too.

```typescript
const reply = await kai.queryInteractive({
  dialect: "postgres", prompt, mode: "sql-only", execution: { sessionTimezone: true },
});
const rows = await kai.executeVerified(reply, vpcPool, {
  tenantId: sessionTenantId, expectedTimezone: "America/Chicago",
});
```

Such a reply needs a `pg` pool, or a client with `release()` or `end()`. A
callback is refused. `TIMEZONE_MISMATCH` means that the reply is not for
`expectedTimezone`, and `TIMEZONE_UNSUPPORTED` that your database does not know
the zone. In both cases the SQL was not sent.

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

`timeout` is in milliseconds. From 0.29.0 it covers the whole request, the body of the
response included. Before, it ended when the headers arrived. The members that only `tenant()` reads
are in [Ask for one tenant](#ask-for-one-tenant).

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
