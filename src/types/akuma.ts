export type SQLDialect = "postgres" | "mysql" | "snowflake" | "bigquery";

export type LiveAkumaDialect = "postgres" | "mysql";

export type QueryMode = "sql-only" | "sql-and-results" | "explain";

export type AkumaSourceStatus = "syncing" | "active" | "error" | "schema_too_large";

export interface Guardrails {
  readOnly?: boolean;
  /** Canonical physical names in all modes. An empty list disables this check
   * except on sample sources, which retain their two-table limit.
   * Nonempty requires postgres/mysql extraction; unsupported SQL fails closed.
   * Qualification is exact; unquoted Postgres entries fold, quoted entries are
   * byte-exact, and MySQL is case-sensitive. See https://www.kaizenaisystems.com/docs for limits. */
  allowTables?: string[];
  denyTables?: string[];
  denyColumns?: string[];
  maxRows?: number;
  timeoutSecs?: number;
}

export interface AkumaQueryRequest {
  dialect: SQLDialect;
  prompt: string;
  mode?: QueryMode;
  maxRows?: number;
  sourceId?: string;
  guardrails?: Guardrails;
}

export interface AkumaQueryResponse {
  sql: string;
  rows?: Record<string, unknown>[];
  explanation?: string;
  tables?: string[];
  warnings?: string[];
  error?: string;
}

export type AkumaInteractiveQueryStatus =
  | "completed"
  | "rejected"
  | "needs_clarification"
  | "abstained"
  | (string & {});

/** What an option of a stateless clarification stands for. A host can map it to
 * its own display name. */
export interface AkumaClarificationRef {
  kind: "table" | "column" | "time_column" | "enum_value" | "measure";
  /** "schema.table", or the table alone with tenantSchema. Absent on a measure. */
  table?: string;
  /** The table is in the tenant's own schema, which is not named. */
  tenantSchema?: boolean;
  /** On a column, a time_column and an enum_value. */
  column?: string;
  /** The value of an enum_value. */
  code?: string;
  /** The name of a measure. */
  name?: string;
}

export interface AkumaClarificationOption {
  id: string;
  /** Text to display. It can contain names from your schema. */
  label: string;
  description?: string;
  /** On every option of a tenant_stateless clarification. */
  ref?: AkumaClarificationRef;
}

export interface AkumaClarification {
  /** Answer tenant_stateless with answerClarification and any other kind with
   * consumeClarification. */
  kind?: "metric_proposal" | "tenant_stateless" | (string & {});
  metricCandidates?: AkumaMetricCandidate[];
  clarificationToken: string;
  question: string;
  options: AkumaClarificationOption[];
  expiresAt: string;
}

/** How provenance facts were derived. `full` = parser-backed extraction of the
 * executed SQL (postgres/mysql); `limited` = generation-metadata fallback —
 * never present `limited` as equivalent to `full`. Extensible enum. */
export type AkumaProvenanceFidelity = "full" | "limited" | (string & {});

export interface AkumaProvenanceJoin {
  type: string;
  left?: string;
  right?: string;
  condition?: string;
}

export interface AkumaProvenanceFilter {
  clause: "where" | "having" | (string & {});
  expression: string;
}

export interface AkumaProvenanceProjection {
  expression: string;
  alias?: string;
}

export interface AkumaProvenanceAggregations {
  groupBy: string[];
  functions: string[];
}

/** Enumerated server-side provenance warning; categories are additive. */
export interface AkumaProvenanceWarning {
  category:
    | "parser_extraction_failed"
    | "dialect_provenance_limited"
    | "statement_shape_unsupported"
    | (string & {});
  detail?: string;
}

/** Structured, server-derived facts about how a completed result was produced.
 * Present only on `completed` envelopes that carry executed SQL. Arrays are
 * always present (possibly empty). */
export interface AkumaProvenance {
  provenanceFidelity: AkumaProvenanceFidelity;
  dialect: string;
  tables: string[];
  joins: AkumaProvenanceJoin[];
  filters: AkumaProvenanceFilter[];
  projections: AkumaProvenanceProjection[];
  aggregations: AkumaProvenanceAggregations;
  warnings: AkumaProvenanceWarning[];
}

export interface AkumaTenantPolicyInput {
  mode: "column_scope" | "schema_per_tenant";
  tenantColumn?: string | null;
  tenantValueType?: "text" | "uuid" | "int64" | null;
  rlsSessionSetting?: string | null;
  allowedTables?: string[];
  sharedReferenceTables?: string[];
  tenantSchemaPrefix?: string | null;
  sharedReferenceSchemas?: string[];
  /** The tables whose tenant column is not `tenantColumn`, by their names in
   * `allowedTables`. Omitted, the API refuses to replace a policy that has scopes
   * (HTTP 409). `{}` removes them. */
  tableScopes?: Record<string, AkumaTableScope>;
}

/** How one table shows which tenant a row belongs to: by its own tenant column,
 * or by the row's parent. A server that does not accept `via` refuses the policy
 * with the problem `table_scope_via_unavailable`. One that accepts no table scopes
 * refuses every table scope with the problem `table_scopes_unavailable`. */
export type AkumaTableScope =
  | { tenantColumn: string; via?: never }
  | { via: AkumaViaScope; tenantColumn?: never };

/** `column` holds the value of `parentKey`, a unique key of the table `parent`. */
export interface AkumaViaScope {
  column: string;
  parent: string;
  parentKey: string;
}

/** Something about a policy that its owner should know. Ignore an unknown `code`. */
export interface AkumaTenantPolicyWarning {
  table?: string;
  code: string;
  problem?: string;
}

/** `tableScopes` is absent for a policy without scopes, so sending back what was
 * read keeps it. */
export interface AkumaSourceTenantPolicy extends Required<Omit<AkumaTenantPolicyInput, "tableScopes">> {
  sourceId: string;
  policyRevision: number;
  createdAt: string;
  updatedAt: string;
  tableScopes?: Record<string, AkumaTableScope>;
  /** Why the policy is not in force, and which tables the present schema no longer supports. */
  warnings?: AkumaTenantPolicyWarning[];
}

/** How queries on one allowed table are held to one tenant: `tenant_column` (by
 * `column`), `shared` (not at all) or `via` (by `parent` and `parentKey`).
 * `evidence` is what the source's schema establishes. */
export interface AkumaTableResolution {
  table: string;
  kind: string;
  column?: string;
  parent?: string;
  parentKey?: string;
  depth: number;
  evidence: string[];
}

/** The result of a check that stores nothing. `policy` can be sent as it is. */
export interface AkumaTenantPolicyValidation {
  valid: true;
  policy: AkumaTenantPolicyInput;
  resolution: AkumaTableResolution[];
  warnings: AkumaTenantPolicyWarning[];
}

/** A policy that was live. */
export interface AkumaTenantPolicyVersion {
  policyRevision: number;
  /** `baseline`, `saved`, `restored`, `draft_activated` or `deleted`. More can follow. */
  event: string;
  /** `trigger`, or `migration` for the version that was live when the history began. */
  provenance: string;
  recordedAt: string;
  restoredFromRevision: number | null;
  /** Names the content. Null when `event` is `deleted`. */
  policyDigest: string | null;
  /** The reporting contract that was live beside the version. `state` is `recorded`,
   * `absent` or `not_applicable`. */
  reportingContract: { state: string; revision: number | null; hash: string | null };
  live: boolean;
  /** Set only by getTenantPolicyVersion, for every `event` but `deleted`. */
  policy?: AkumaTenantPolicyInput;
}

/** A page of versions, the newest first and without their policies. */
export interface AkumaTenantPolicyVersionList {
  versions: AkumaTenantPolicyVersion[];
  /** The `before` of the next page. Absent on the last one. */
  nextBefore?: number;
}

/** One side of a comparison: a policy revision, the live policy or the draft. */
export type AkumaPolicyDiffSide = number | "live" | "draft";

/** What differs between two policies. `from` and `to` are as they were requested. */
export interface AkumaPolicyDiff {
  from: string;
  to: string;
  changes: AkumaPolicyChange[];
}

/** `path` is a JSON pointer into the policy. `add` has no `from`, and `remove` no
 * `to`. A list is a set: a name that joins or leaves it is an `add` or a `remove`
 * at the path of the list. */
export interface AkumaPolicyChange {
  path: string;
  op: "add" | "remove" | "replace";
  from?: unknown;
  to?: unknown;
}

/** What somebody reviewed. The write changes nothing and returns HTTP 409 when it
 * would save another policy, leave another contract in place, or judge the policy
 * against another schema. */
export interface AkumaPolicyReview {
  policyDigest: string;
  /** The contract that is live afterwards. Null for none. */
  contractHash: string | null;
  schemaDigest: string;
}

/** The live revisions that were read. 0 means that there is no policy, or no
 * reporting contract. */
export interface AkumaRestoreTenantPolicyRequest {
  expectedPolicyRevision: number;
  expectedContractRevision: number;
  /** Lets a version without `tableScopes` remove those of the live policy. A version
   * that has them returns HTTP 400 with it. */
  clearTableScopes?: boolean;
  reviewed?: AkumaPolicyReview;
}

export interface AkumaContractIdentity {
  revision: number;
  hash: string;
}

/** The policy that is live after a restore. It has a new `policyRevision`, so every
 * earlier tenant token is invalid. */
export interface AkumaRestoredTenantPolicy extends AkumaSourceTenantPolicy {
  restoredFromRevision: number;
  tokensInvalidated: true;
  /** The reporting contract that stays live, or null. */
  contractKept: AkumaContractIdentity | null;
  warnings: AkumaTenantPolicyWarning[];
}

/** The members of an AkumaTenantPolicyInput, which a draft can hold against the rules. */
export interface AkumaTenantPolicyDraftPolicy {
  mode: string;
  tenantColumn?: string | null;
  tenantValueType?: string | null;
  rlsSessionSetting?: string | null;
  allowedTables?: string[];
  sharedReferenceTables?: string[];
  tenantSchemaPrefix?: string | null;
  sharedReferenceSchemas?: string[];
  /** Omitted is not the same as `{}`. Only `{}` removes the scopes of the live policy. */
  tableScopes?: Record<string, AkumaTableScope>;
}

export interface AkumaTenantPolicyDraftInput {
  policy: AkumaTenantPolicyDraftPolicy;
  /** What the activation does with the reporting contract. Omitted, it is kept. */
  reportingContract?:
    | { disposition: "keep" | "remove"; contract?: never }
    | { disposition: "replace"; contract: AkumaReportingContract };
  /** The draft that was read, and its version. Version 0 means that there was none.
   * Omitted, the draft replaces whatever is stored. */
  expectedDraftId?: string;
  expectedDraftVersion?: number;
}

/** The draft of a source. It is never in force: only activateTenantPolicyDraft makes
 * it the policy. */
export interface AkumaTenantPolicyDraft {
  draftId: string;
  draftVersion: number;
  /** Names what would be activated. */
  draftDigest: string;
  /** What was live when the draft was saved. Null for none. */
  basePolicyRevision: number | null;
  baseContractRevision: number | null;
  policy: AkumaTenantPolicyDraftPolicy;
  reportingContract: {
    disposition: "keep" | "replace" | "remove";
    /** In its normal form. Only with `replace`, as `contractHash`. */
    contract?: AkumaReportingContract;
    contractHash?: string;
    warnings: AkumaReportingContractProblem[];
  };
  /** Whether the policy and the contract fit the source as it is now. `problems` says why not.
   * A server that does not accept table scopes, or changes to a contract, refuses to activate a
   * valid draft that needs them. */
  valid: boolean;
  problems: AkumaPolicyProblem[];
  warnings: AkumaTenantPolicyWarning[];
  updatedAt: string;
}

/** A reason to refuse a policy. `path` is a JSON pointer into the request that saved
 * it. Handle an unknown `code` as a refusal without a known reason. */
export interface AkumaPolicyProblem {
  path: string;
  code: string;
  detail?: string;
}

/** The draft and the live revisions that were read. 0 means that there is no policy,
 * or no reporting contract. */
export interface AkumaActivateTenantPolicyDraftRequest {
  draftId: string;
  draftDigest: string;
  expectedPolicyRevision: number;
  expectedContractRevision: number;
  reviewed?: AkumaPolicyReview;
}

/** The policy that is live after an activation. It has a new `policyRevision`, so
 * every earlier tenant token is invalid. */
export interface AkumaActivatedTenantPolicy extends AkumaSourceTenantPolicy {
  tokensInvalidated: true;
  /** The reporting contract that is live now, or null. */
  reportingContract: AkumaContractIdentity | null;
  warnings: AkumaTenantPolicyWarning[];
}

export type AkumaTenantTokenRequest = (
  | { tenantValue: string; tenantSchema?: never }
  | { tenantSchema: string; tenantValue?: never }
) & {
  ttlSeconds?: number;
  /** A canonical IANA name, such as America/Chicago or UTC. Days and "today" in the
   * tenant's answers are then those of that zone. PostgreSQL sources only. */
  timezone?: string;
  /** Lets the token call verifyTenantSql. */
  allowSqlVerify?: boolean;
  /** From 1,001 to 100,000. Lets a request that sets execution.rowProbe ask for up
   * to that many rows. executeVerifiedStream runs the reply. Without it the token's
   * ceiling is 1,000 rows. */
  exportMaxRows?: number;
};

export interface AkumaTenantTokenResponse {
  sourceId: string;
  mode: AkumaTenantPolicyInput["mode"];
  token: string;
  expiresAt: string;
  policyRevision: number;
  timezone?: string;
  /** The requested exportMaxRows. The server can lower the ceiling or turn export
   * off later, for this token too. */
  exportMaxRows?: number;
}

export interface AkumaListUnansweredQuestionsRequest {
  window?: "24h" | "7d" | "30d";
  scope?: "all" | "scoped" | "unscoped";
  limit?: number;
}

export interface AkumaUnansweredQuestion {
  promptSha256: string;
  count: number;
  distinctTenantCount: number;
  reason: string;
  scoped: boolean;
  lastSeenAt: string;
  samplePrompt: string | null;
}

export interface AkumaUnansweredQuestionsResponse {
  sourceId: string;
  window: "24h" | "7d" | "30d";
  totalUnanswered: number;
  questions: AkumaUnansweredQuestion[];
}

export interface AkumaListSuggestionsRequest {
  /** How many UTC days to count, today included, from 1 to 30. */
  days?: number;
}

/** Counts tenant queries that were refused on a table or a column, or answers that filtered
 * on a code column without declared meanings. `reason`, `action` and `detail` are open
 * strings: handle a value you do not know as one without advice. */
export interface AkumaSuggestion {
  reason: string;
  schema: string;
  table: string;
  /** Empty when the count is about the table. */
  column: string;
  events: number;
  lastSeenDay: string;
  action: string;
  detail: string;
}

/** Counts the refused and withheld tenant queries of one reason. */
export interface AkumaReasonTotal {
  reason: string;
  events: number;
}

export interface AkumaSuggestionsResponse {
  sourceId: string;
  days: number;
  /** The first UTC day that is counted. */
  since: string;
  /** True under a `schema_per_tenant` policy, where a schema name can name a tenant.
   * `signals` is then empty. */
  subjectsSuppressed: boolean;
  signals: AkumaSuggestion[];
  reasonTotals: AkumaReasonTotal[];
  /** True when more signals exist than the API returns. */
  truncated: boolean;
}

export interface AkumaInventoryTable {
  name: string;
  /** The `schema.table` under which a tenant query finds the table. Absent when tenant
   * queries skip it. */
  servedAs?: string;
  columns: string[];
}

/** The names in the schema that tenant queries are checked against. `schemaRevision` is 0
 * while the source has no schema. */
export interface AkumaSchemaInventory {
  sourceId: string;
  dialect: SQLDialect;
  schemaRevision: number;
  tables: AkumaInventoryTable[];
}

export interface AkumaTenantScopeReceipt {
  mode: "column_ast" | "column_ast_and_rls" | "schema_per_tenant";
  verified: true;
  scopedTables: number;
  sharedReferenceTables: number;
  rlsArmed: boolean;
  /** The +session_tz values are on a reply whose SQL must run in reporting.timezone.
   * The +row_probe values appear only when the request set execution.rowProbe. */
  checker:
    | "sql_parser_pg"
    | "sql_parser_pg+db_txn"
    | "sql_parser_pg+session_tz"
    | "sql_parser_pg+db_txn+session_tz"
    | "sql_parser_pg+row_probe"
    | "sql_parser_pg+db_txn+row_probe"
    | "sql_parser_pg+session_tz+row_probe"
    | "sql_parser_pg+db_txn+session_tz+row_probe"
    | "sql_parser_mysql"
    | "sql_parser_mysql+row_probe";
}

/** The outermost row limit of the SQL in a completed tenant reply. */
export interface AkumaRowBound {
  /** The most rows a runner may return. */
  cap: number;
  /** The LIMIT in result.sql. It is cap + 1 exactly when probe is true. */
  sqlLimit: number;
  /** Who wrote the limit: Kai, the generated query itself, or submitted SQL. */
  source: "injected" | "query" | "saved";
  /** Kai asked for one row past the cap, which shows whether more rows exist. */
  probe: boolean;
  /** The request set execution.rowProbe. */
  probeRequested: boolean;
  offset?: number;
  /** Kai replaced its own earlier limit, because the request set rebound. */
  rebound?: boolean;
}

/** A table by name. A table in the tenant's own schema has tenantSchema set and
 * no schema in table. */
export interface AkumaScopeSummaryTable {
  table: string;
  tenantSchema?: true;
}

export interface AkumaScopeSummaryRead extends AkumaScopeSummaryTable {
  role: string;
  instances: number;
}

/** A condition on every returned row. The kind says which other members it has:
 * "comparison", "period", "required" (a filter that the reporting contract
 * requires) or "enum" (codes that it declares). */
export interface AkumaScopeSummaryFilter extends AkumaScopeSummaryTable {
  kind: string;
  appliesTo: string;
  column: string;
  operator?: string;
  /** Values of the SQL, or codes that the reporting contract declares. The literal
   * is null when the value is too long or could repeat the tenant. */
  values?: ({ type: string; literal: string | null; suppressed?: true } | { code: string; label: string })[];
  /** A range relative to the time the SQL runs. */
  period?: { name: string; count: number; unit: string; andLater: boolean };
  /** A required filter has a test, which is "is_null", or the contract's expression. */
  test?: string;
  expression?: string;
  /** Of an enum filter: "include" or "exclude". */
  polarity?: string;
  /** The exclusion can also leave out rows where column is NULL. */
  excludesEmpty?: true;
}

export interface AkumaScopeSummaryUnit {
  position: number;
  unit: string;
  aggregate: "none" | "sum" | "avg" | "min" | "max" | "other";
  /** The output with the currency of each row. */
  currencyPosition?: number;
  /** The one currency of every row. At most one of the two is set. */
  currency?: string;
}

/**
 * What the SQL of a completed tenant reply reads and how it is limited. The
 * server derives it from the proven SQL, never from a model. text renders the
 * other members in English. It holds table and column names of the source, so
 * show it as plain text and never as HTML or a prompt.
 */
export interface AkumaScopeSummary {
  version: number;
  /** "full", "partial" or "minimal". Treat another value as "minimal". */
  detail: string;
  /** The detail is "full": nothing was left out. */
  complete: boolean;
  text: string;
  reads: AkumaScopeSummaryRead[];
  tenant: { state: string; rls: boolean };
  structure: {
    /** 0 when unknown. */
    blocks: number;
    setOperation: string | null;
    branches: number;
    outerJoins: number;
    /** Joins without a join condition. */
    crossJoins: number;
    repeatedTables: AkumaScopeSummaryTable[];
  };
  filters: AkumaScopeSummaryFilter[];
  /** The conditions that filters does not describe. */
  unlisted: { conditions: number; kinds: string[] };
  grouping: (Partial<AkumaScopeSummaryTable> & { column?: string; bucket?: string; calculated?: true })[];
  units: AkumaScopeSummaryUnit[];
  /** position is the 1-based output, when the key is one. type is "number", "date",
   * "boolean" or "text", when the server knows it. */
  sort: (Partial<AkumaScopeSummaryTable> & { position?: number; column?: string; calculated?: true; type?: string; direction: string })[];
  limit: { rows: number; sqlLimit: number; source: AkumaRowBound["source"]; probe: boolean; offset: number };
  /** That of the tenant token, if it has one. */
  timezone?: string;
}

/**
 * How the returned rows relate to the statement's full result:
 * - "none": every row was returned.
 * - "exact": a row past the cap exists and was left out.
 * - "possible": the cap was reached, and nothing shows whether more rows exist.
 * - "limit_reached": the statement's own limit, below the cap, was reached.
 * - "unknown": the reply has no rowBound, because it predates that member.
 */
export type AkumaTruncation = "none" | "exact" | "possible" | "limit_reached" | "unknown";

export interface AkumaVerifiedResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount: number;
  /** null when truncation is "unknown". */
  rowCap: number | null;
  truncation: AkumaTruncation;
  /** The cap was reached: truncation is "exact" or "possible". */
  truncated: boolean;
}

export interface AkumaExecuteVerifiedOptions {
  tenantId: string;
  /** PostgreSQL only. MySQL and MariaDB have no row-level security. */
  rlsSetting?: string;
  timeoutMs?: number;
  /** Refuse a reply that was not checked against the reporting contract with this hash. */
  expectedReportingContractHash?: string;
  /** Refuse a reply whose time zone is not this one. */
  expectedTimezone?: string;
}

export interface AkumaStreamVerifiedOptions extends AkumaExecuteVerifiedOptions {
  /** Limits the whole run, the time in the sink included. 30 seconds by default,
   * five minutes at most. */
  timeoutMs?: number;
  /** The most rows that one call of the sink gets, from 100 to 5,000. 1,000 by
   * default. Lower it when single rows are large. */
  batchRows?: number;
  /** Cancels the run, which then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** What executeVerifiedStream read. It has no rows, because the sink got them. */
export interface AkumaStreamResult {
  rowCount: number;
  rowCap: number;
  truncation: Exclude<AkumaTruncation, "unknown">;
  /** The cap was reached: truncation is "exact" or "possible". */
  truncated: boolean;
}

export interface AkumaPgQueryResultLike<TRow = Record<string, unknown>> {
  rows: TRow[];
  /** Column metadata, used to refuse results with duplicate column names. */
  fields?: ReadonlyArray<{ name: string }>;
}

export interface AkumaPgClientLike {
  query<TRow = Record<string, unknown>>(
    text: string, values?: readonly unknown[],
  ): Promise<AkumaPgQueryResultLike<TRow>>;
  release?: (err?: Error | boolean) => void;
  /** Closes a client that has no release(). A reply with a time zone needs one of the two. */
  end?: () => unknown;
}

export interface AkumaPgPoolLike {
  connect(): Promise<AkumaPgClientLike>;
}

/** The part of a mysql2/promise connection the runner uses. */
export interface AkumaMySqlConnectionLike {
  query(options: {
    sql: string; values: unknown[]; rowsAsArray: boolean; nestTables: boolean; supportBigNumbers: boolean;
  }): Promise<[unknown, unknown]>;
  /** Closes the connection for good. A pool must not reuse it. */
  destroy(): void;
  release?: () => void;
}

export interface AkumaMySqlPoolLike {
  getConnection(): Promise<AkumaMySqlConnectionLike>;
}

/** Calls run with one idle connection and returns the rows that run gives it.
 * It cannot replace them or hide a failure. Change rows after the runner returns. */
export type AkumaVerifiedTxRunner<TRow = Record<string, unknown>> =
  (run: (client: AkumaPgClientLike | AkumaMySqlConnectionLike) => Promise<TRow[]>) => Promise<TRow[]>;

/** The database must match the reply: PostgreSQL, or MySQL and MariaDB for a sql_parser_mysql checker. */
export type AkumaVerifiedExecutor<TRow = Record<string, unknown>> =
  AkumaPgPoolLike | AkumaPgClientLike | AkumaMySqlPoolLike | AkumaMySqlConnectionLike | AkumaVerifiedTxRunner<TRow>;

/** What executeVerifiedStream can run on. It takes no function executor. */
export type AkumaStreamExecutor = Exclude<AkumaVerifiedExecutor, AkumaVerifiedTxRunner>;

/** Every rule of the source's reporting contract that applies to the SQL holds,
 * and the SQL is fit to run in `timezone`. This is no proof that the SQL answers
 * the question. A receipt has a contract, a time zone or both. */
export interface AkumaReportingReceipt {
  verified: true;
  checker: "reporting_ast_pg" | "reporting_ast_mysql";
  /** Set together with contractHash, when the source has a reporting contract. */
  contractRevision?: number;
  contractHash?: string;
  /** The time zone of the tenant token. */
  timezone?: string;
  /** How many rules of each kind applied, and the measures that a result column calculates. */
  rules: { requiredFilters: number; enumColumns: number; unitColumns: number; measures: string[] };
}

/** The label of each stored code. An integer code is a decimal string. */
export interface AkumaColumnEnum {
  type: "integer" | "string";
  values: Record<string, string>;
}

/** What the reporting contract says about one result column. Match it by `index`:
 * names can repeat and can be empty. A column without an entry is unknown, which
 * does not mean that it has no unit or codes. */
export interface AkumaColumnMetadata {
  index: number;
  name: string;
  table?: string;
  column?: string;
  enum?: AkumaColumnEnum;
  aggregate?: string;
  measure?: string;
  /** Divide by 10 to the power of `scale` for the major unit. `currency` is the one currency of
   * every row, and `currencyOutput` the result column that holds the currency of each row. */
  unit?: { unit: "minor"; scale: number; currencyColumn?: string; currency?: string; currencyOutput?: string };
}

/** An owner's rules for the SQL of tenant answers. */
export interface AkumaReportingContract {
  version: 1;
  /** By schema (the database on MySQL and MariaDB) and then table name. */
  tables: Record<string, Record<string, AkumaReportingContractTable>>;
  measures?: Record<string, AkumaReportingContractMeasure>;
}

export interface AkumaReportingContractTable {
  requiredFilters?: string[];
  columns?: Record<string, AkumaReportingContractColumn>;
}

/** Sets at least one member. */
export interface AkumaReportingContractColumn {
  enum?: AkumaColumnEnum;
  unit?: { unit: "minor"; scale: number; currencyColumn?: string; currency?: string };
  timestamp?: "utc";
}

export interface AkumaReportingContractMeasure {
  table: string;
  expression: string;
  unit?: string;
  description?: string;
}

/** A problem or a warning. `path` is a JSON pointer into the contract. */
export interface AkumaReportingContractProblem {
  path: string;
  code: string;
}

/** A stored contract in its normal form, which can differ from the upload. */
export interface AkumaSourceReportingContract {
  sourceId: string;
  dialect: "postgres" | "mysql";
  formatVersion: 1;
  contractRevision: number;
  contractHash: string;
  contract: AkumaReportingContract;
  warnings: AkumaReportingContractProblem[];
  createdAt: string;
  updatedAt: string;
  /** Set by setReportingContract only: the stored content was already the same. */
  unchanged?: boolean;
}

export interface AkumaReportingContractValidation {
  valid: true;
  contractHash: string;
  contract: AkumaReportingContract;
  warnings: AkumaReportingContractProblem[];
}

export interface AkumaInteractiveQueryResponse {
  tenantScope?: AkumaTenantScopeReceipt;
  /** Set on a completed tenant answer whose source has a reporting contract or
   * whose token has a time zone. */
  reporting?: AkumaReportingReceipt;
  /** Set, possibly empty, only with a reporting contract. */
  columnMetadata?: AkumaColumnMetadata[];
  /** Present with tenantScope, unless the reply predates it. */
  rowBound?: AkumaRowBound;
  /** On completed tenant replies. */
  scopeSummary?: AkumaScopeSummary;
  /** Present when the request asked for it. Keep it on your server with the reply.
   * It is opaque, and only Kaizen can check its signature. */
  receipt?: string;
  code?: string;
  metric?: AkumaMetric;
  status: AkumaInteractiveQueryStatus;
  /** On abstained, absent except for an oversized clarification replay's
   * placeholder: exactly `sql: ""` and a non-empty `warnings`, nothing else. */
  result?: AkumaQueryResponse;
  clarification?: AkumaClarification;
  provenance?: AkumaProvenance;
  /** Set, possibly empty, on completed, rejected and abstained envelopes executed
   * while confirmed lookup decodes were enabled; absent when the server omits them. */
  confirmedSemantics?: AkumaConfirmedSemantic[];
  driftedSemantics?: AkumaConfirmedDecodeDrift[];
  rawResponse?: Record<string, unknown>;
}

export interface AkumaInteractiveConsumeRequest {
  clarificationToken: string;
  optionId: string;
  /**
   * Sent as the Idempotency-Key header. First successful consume wins; same
   * token + same key replays the persisted result; same token + different key
   * is rejected (409). Required.
   */
  idempotencyKey: string;
  /** The declaration of the query, repeated: the API needs it here too. */
  execution?: AkumaQueryExecution;
}

export interface AkumaExplainResponse {
  sql: string;
  explanation: string;
}

export interface AkumaColumn {
  name: string;
  type: string;
  nullable?: boolean;
  description?: string;
  examples?: string[];
  /** What the database's catalog says about the column. Omitted means unknown.
   * Reporting contracts and table scopes use `facts` and never read `nullable`. */
  facts?: AkumaColumnFacts;
}

export interface AkumaColumnFacts {
  notNull: boolean;
  typeKind: "base" | "domain" | "other";
  collation?: string;
  /** PostgreSQL only. */
  collationDeterministic?: boolean;
  /** Integer columns of MySQL and MariaDB only. Needs `keyEvidence: 1`. */
  unsigned?: boolean;
}

export interface AkumaForeignKey {
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface AkumaTable {
  name: string;
  description?: string;
  columns: AkumaColumn[];
  primaryKey?: string[];
  foreignKeys?: AkumaForeignKey[];
  /** The unique keys beside `primaryKey` that the database enforces for every
   * row, each in key order. Needs `keyEvidence: 1`. */
  uniqueKeys?: string[][];
  /** Whether the table's rows can be read through another table. Omitted means
   * unknown, and a policy with `tableScopes` then refuses the table. Needs
   * `keyEvidence: 1`. */
  facts?: AkumaTableFacts;
}

/** Facts about the rows of a table. State the first four, also when a list is
 * empty. On MySQL and MariaDB they are always [], false, [] and true. */
export interface AkumaTableFacts {
  /** The tables that this one inherits from or is a partition of, at any depth. */
  ancestors: string[];
  ordinaryChildren: boolean;
  /** The partitions below this table, at any depth. */
  partitionDescendants: string[];
  /** False when a partition is missing from `partitionDescendants`. */
  partitionDescendantsComplete: boolean;
  keyGaps?: ("primary_key_semantics" | "column_grants")[];
}

export interface AkumaSchemaRequest {
  sourceId?: string;
  name?: string;
  dialect: SQLDialect;
  version?: string;
  tables: AkumaTable[];
  /** The version of the rules for `uniqueKeys`, `facts` on a table and
   * `facts.unsigned`. Set it to 1 with any of them. */
  keyEvidence?: 0 | 1;
  /** Only with `sourceId`. The live `policyRevision` you read, and 0 when the source has no
   * policy. When another one is live, the API returns HTTP 409 with the code
   * `tenant_policy_conflict` and writes nothing. Without it the upload is not guarded. */
  expectedTenantPolicyRevision?: number;
  /** Only with `expectedTenantPolicyRevision`. The policy to put in force together with this
   * schema, in one commit. It cannot have `tableScopes`. Earlier tenant tokens stop working. */
  tenantPolicy?: Omit<AkumaTenantPolicyInput, "tableScopes">;
}

export type AkumaSourceAdmissionMode = "full" | "probe_assisted" | "unknown";

export interface AkumaSource {
  id: string;
  name: string;
  dialect: SQLDialect;
  isManual: boolean;
  isSample?: boolean;
  targetSchemas: string[];
  status: AkumaSourceStatus;
  lastError?: string;
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
  admissionMode?: AkumaSourceAdmissionMode;
  aboveCap?: boolean;
  tableCountVisible?: number;
}

export interface AkumaCreateSourceRequest {
  name: string;
  dialect: LiveAkumaDialect;
  targetSchemas?: string[];
  connectionString: string;
}

export interface AkumaSourcesResponse {
  sources: AkumaSource[];
  sampleAvailable?: boolean;
}

export interface AkumaSourceMutationResponse {
  status: string;
  sourceId?: string;
  source?: AkumaSource;
  alreadyExisted?: boolean;
  tables?: number;
  /** The tables of the source's tenant policy that an uploaded schema no longer supports.
   * After an upload with a `tenantPolicy`, the warnings of that policy save too. */
  policyWarnings?: AkumaTenantPolicyWarning[];
  /** After an upload that sent `expectedTenantPolicyRevision`: the live `policyRevision`,
   * and 0 when the source has no policy. */
  tenantPolicyRevision?: number;
}

export type AkumaSchemaResponse = AkumaSourceMutationResponse;

/** Existing ordinary query requests remain accepted by queryInteractive. */
export interface AkumaInteractiveQueryRequest extends AkumaQueryRequest {
  metricAction?: "teach" | "skip";
  /** Tenant tokens only. The SDK never sends it unless you set it. */
  execution?: AkumaQueryExecution;
  /** Tenant tokens only. Asks for a signed receipt with the completed reply. The
   * SDK never sends it unless you set it. */
  receipts?: "signed";
  /** Tenant tokens in sql-only mode only. Lets Kai return two or three choices
   * when the question could mean different things. A clarified answer is two billed
   * questions. The SDK never sends it unless you set it. */
  clarifications?: "stateless";
  /** The choice that answers a stateless clarification. answerClarification builds
   * the whole request. */
  clarificationReply?: AkumaClarificationReply;
  /** The earlier answer that the prompt refers to. followUpFrom builds it. */
  followUp?: AkumaFollowUp;
}

export interface AkumaClarificationReply {
  token: string;
  optionId: string;
}

/** An earlier question, the SQL that answered it and the receipt for both, exactly
 * as they were sent and received. It never carries result rows. */
export interface AkumaFollowUp {
  priorQuestion: string;
  priorSql: string;
  receipt: string;
}

/** SQL to prove for the tenant of the client's token. Kaizen does not run it. */
export interface AkumaVerifyTenantSqlRequest {
  /** One SELECT statement in the dialect. */
  sql: string;
  dialect: "postgres" | "mysql";
  /** The row cap, up to the token's ceiling. Without it, or with 0, the cap is 1,000. */
  maxRows?: number;
  execution?: AkumaQueryExecution;
  /** Asks for a new LIMIT, for the maxRows of this request, in place of the one
   * that Kai added to sql. receipt is the one that came with that SQL. Another LIMIT
   * is part of the query, and the server answers 409 with the code row_bound_fixed. */
  rebound?: { receipt: string };
}

/** What the code that runs the reply can do. */
export interface AkumaQueryExecution {
  /** The SQL will run in the time zone of the tenant token, as every runner of this
   * SDK runs it. A token with a time zone needs this, and any other token ignores
   * it. SDK 0.26.0 and older runners refuse the reply. */
  sessionTimezone?: boolean;
  /** Whatever runs the reply returns at most rowBound.cap rows and reports
   * whether more exist, as executeVerifiedResult does. SDK 0.26.0 and older
   * runners refuse the reply. */
  rowProbe?: boolean;
}
export interface AkumaMetricFilter { column: string; keep: boolean }
export interface AkumaMetricRecipe { table: string; measure: string; dateColumn: string; filter: AkumaMetricFilter | null }
export interface AkumaMetricFieldStatus { table: string; measure: string; date: string; filter: string }
export interface AkumaMetricCandidate { optionId: string; recipe: AkumaMetricRecipe; fieldStatus: AkumaMetricFieldStatus; savedVersion?: number }
export interface AkumaMetricDefinition { id: string; term: string; version: number; createdAt: string; recipe: AkumaMetricRecipe; fieldStatus: AkumaMetricFieldStatus }
export interface AkumaMetricActive { id: string; version: number; recipeDigest: string }
export interface AkumaMetricMonth { label: string; start: string; endExclusive: string }
export interface AkumaMetricReadBackField { field: string; value: string; status: string }
export interface AkumaMetricReadBack { fields: AkumaMetricReadBackField[]; checked: string[]; notVerified: string[] }
/** Applied, then reason, identify the documented executed/note/refusal member sets. */
export interface AkumaMetric {
  applied: boolean;
  reason?: string;
  detail?: string;
  term?: string;
  definitionId?: string;
  version?: number;
  origin?: "saved" | "this_question" | (string & {});
  recipe?: AkumaMetricRecipe;
  recipeDigest?: string;
  sqlDigest?: string;
  month?: AkumaMetricMonth;
  readBack?: AkumaMetricReadBack;
  computedAt?: string;
  status?: string;
  activeAtCompletion?: AkumaMetricActive | null;
  checkedAt?: string;
  canonicalPrompt?: string;
}
export type AkumaCreateMetricDefinitionRequest = { sourceId: string; idempotencyKey: string } & (
  { clarificationToken: string } |
  { term: string; restoreVersion: number; expectedActiveVersion: number | null }
);
export interface AkumaCreateMetricDefinitionResponse { definition: AkumaMetricDefinition; supersededVersion: number | null }
export interface AkumaListMetricDefinitionsResponse { definitions: AkumaMetricDefinition[] }
export interface AkumaForgetMetricDefinitionResponse { definition: AkumaMetricDefinition }
/** Present in transport error.data; never copied to the transport error's code. */
export interface AkumaMetricCodeError { error: string; code: string; request_id: string }

/** A confirmed decode the final executed SQL was proven to apply (value-free). */
export interface AkumaConfirmedSemantic {
  id: string;
  version: number;
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  proofKind: "proven_join" | "proven_literal" | "proven_both" | "proven_inline_case" | "proven_inline_case_and_literal" | (string & {});
  confirmedBy: string;
  confirmedAt: string;
  promotionRecordDigest: string;
}
export interface AkumaConfirmedDecodeColumn { kind?: "lookup_table" | "inline_dictionary"; sourceSchema: string; sourceTable: string; sourceColumn: string }
/** A confirmed decode that was not used, with a fixed value-free reason. `version`
 * and `target` are present only once the stored row authenticated them. */
export interface AkumaConfirmedDecodeDrift {
  id?: string;
  version?: number;
  target?: AkumaConfirmedDecodeColumn;
  reason: string;
}
/** Lookup targets require the four lookup identifiers. Inline targets omit them. */
export interface AkumaConfirmedDecodeTarget extends AkumaConfirmedDecodeColumn {
  lookupSchema?: string;
  lookupTable?: string;
  codeColumn?: string;
  labelColumn?: string;
  /** Omitted for a scopeless lookup. */
  scopeColumn?: string;
}
/** The owner's confirmed meanings; categoryOrScope is null for a scopeless lookup. */
export interface AkumaConfirmedDecodeSelection { categoryOrScope: string | null; codeToMeaning: Record<string, string> }
export interface AkumaConfirmedDecodeDigests {
  evidenceDigest: string;
  proposalDigest: string;
  verificationDigest: string;
  promotionRecordDigest?: string;
  objectSchemaFingerprint: string;
  targetBindingDigest: string;
  lookupDataSha256?: string;
}
export interface AkumaConfirmedDecodeCheck {
  name: string;
  outcome: "passed" | "contradicted" | "inconclusive" | (string & {});
  reason: string;
  truncated: boolean;
}
/** Advisory Check warning. Present counts are positive integers. */
export interface AkumaConfirmedDecodeWarning {
  code: string;
  alternateLabelColumns?: string[];
  competingScopeCount?: number;
  unusedDeclaredCodeCount?: number;
}
type SuggestionColumn = Pick<AkumaConfirmedDecodeColumn, "sourceSchema" | "sourceTable" | "sourceColumn">;

/** Omit all source identifiers for catalog discovery, or supply all three for codes. */
export type AkumaSuggestConfirmedDecodesRequest = { guardrails?: Guardrails } & (
  | { sourceSchema?: never; sourceTable?: never; sourceColumn?: never }
  | SuggestionColumn
);

export interface AkumaSuggestedLookupCandidate extends SuggestionColumn {
  lookupSchema: string;
  lookupTable: string;
  codeColumn: string;
  labelColumn: string;
  scopeColumn?: string;
  reason: "foreign_key" | "name_match";
  alreadyConfirmed: boolean;
}

export interface AkumaSuggestedInlineCandidate extends SuggestionColumn {
  sourceType: string;
  /** Zero when statistics are unavailable. */
  estimatedDistinct: number;
  alreadyConfirmed: boolean;
}

export type AkumaSuggestConfirmedDecodesResponse =
  | { mode: "discover"; lookupCandidates: AkumaSuggestedLookupCandidate[]; inlineCandidates: AkumaSuggestedInlineCandidate[] }
  | (SuggestionColumn & { mode: "codes"; status: "ok"; sourceType: string; codes: string[]; alreadyConfirmed: boolean })
  | { mode: "codes"; status: "refused"; refusalReason: string; codes: [] };

/** Use either lookup fields or an inline dictionary. The client validates the binding before sending. */
export interface AkumaCheckConfirmedDecodeRequest extends AkumaConfirmedDecodeTarget {
  categoryOrScope?: string | null;
  codeToMeaning?: Record<string, string>;
  guardrails?: Guardrails;
}
export interface AkumaCheckConfirmedDecodeCompatibleResponse {
  verdict: "DataCompatible";
  verificationId: string;
  expiresAt: string;
  /** The column's active version when checked (0 when none); pass to Confirm. */
  expectedActiveVersion: number;
  target: AkumaConfirmedDecodeTarget;
  preview: AkumaConfirmedDecodeSelection;
  warnings: AkumaConfirmedDecodeWarning[];
  checks: AkumaConfirmedDecodeCheck[];
  digests: AkumaConfirmedDecodeDigests;
}
/** A value-free refusal; nothing is staged. */
export interface AkumaCheckConfirmedDecodeRefusedResponse {
  verdict: "Contradicted" | "Inconclusive";
  reason: string;
  failedCheck: string;
  target?: AkumaConfirmedDecodeTarget;
  checks: AkumaConfirmedDecodeCheck[];
}
/** A verdict this SDK version does not know (for example a future one). It is
 * never confirmable; handle it generically. */
export interface AkumaCheckConfirmedDecodeUnknownResponse {
  verdict: string;
  checks: AkumaConfirmedDecodeCheck[];
}
/** A Check verdict. The open Unknown branch keeps the union sound but stops a
 * plain `verdict ===` comparison from narrowing it: narrow with
 * `isAkumaCheckDataCompatible` and `isAkumaCheckRefused`. */
export type AkumaCheckConfirmedDecodeResponse =
  | AkumaCheckConfirmedDecodeCompatibleResponse
  | AkumaCheckConfirmedDecodeRefusedResponse
  | AkumaCheckConfirmedDecodeUnknownResponse;
/** idempotencyKey is required and sent only as the Idempotency-Key header. */
export interface AkumaConfirmConfirmedDecodeRequest { verificationId: string; expectedActiveVersion: number; idempotencyKey: string }
export interface AkumaRevokeConfirmedDecodeRequest { expectedActiveVersion: number }
export interface AkumaConfirmedDecodeSummary {
  id: string;
  sourceId: string;
  version: number;
  supersededVersion: number | null;
  state: "human_confirmed" | (string & {});
  /** True on a same-key Confirm replay (HTTP 200). */
  replayed: boolean;
  target: AkumaConfirmedDecodeColumn;
  confirmedAt: string;
  endedAt?: string;
  endReason?: "revoked" | "superseded" | (string & {});
  digests: AkumaConfirmedDecodeDigests;
}
export interface AkumaConfirmedDecodeMutationResponse { confirmedDecode: AkumaConfirmedDecodeSummary }
export interface AkumaActiveConfirmedDecode {
  id: string;
  version: number;
  confirmedAt: string;
  target: AkumaConfirmedDecodeTarget;
  selection: AkumaConfirmedDecodeSelection;
  digests: AkumaConfirmedDecodeDigests;
}
export interface AkumaListConfirmedDecodesResponse { active: AkumaActiveConfirmedDecode[]; drifted: AkumaConfirmedDecodeDrift[] }
/** Present in transport error.data; never copied to the transport error's code. */
export interface AkumaConfirmedDecodeCodeError { error: string; code: string; request_id: string }

export interface AkumaCurationInput {
  entityKind: "table" | "column";
  entityName: string;
  displayName?: string;
  excludedFromOnboarding?: boolean;
  excludedFromQueries?: boolean;
}

export interface AkumaCurationRule {
  id: string;
  entityKind: "table" | "column";
  entityName: string;
  displayName: string;
  excludedFromOnboarding: boolean;
  excludedFromQueries: boolean;
}

export interface AkumaCurationResponse {
  sourceId: string;
  rules: AkumaCurationRule[];
}

export interface AkumaCreateSavedQueryRequest {
  name: string;
  sql: string;
  description?: string;
  prompt?: string;
  favorite?: boolean;
}

export interface AkumaUpdateSavedQueryRequest {
  name?: string;
  sql?: string;
  description?: string;
  favorite?: boolean;
}

export interface AkumaVerifySavedQueryRequest {
  expectedSqlDigest?: string;
}

export interface AkumaRunSavedQueryRequest {
  expectedSqlDigest?: string;
  requireVerified?: boolean;
  maxRows?: number;
}

export interface AkumaSavedQuery {
  id: string;
  sourceId: string;
  name: string;
  description: string;
  prompt: string;
  sql: string;
  sqlDigest: string;
  dialect: "postgres" | "mysql";
  favorite: boolean;
  verificationStatus: "unverified" | "verified" | "needs_reverify";
  verifiedBy: string;
  verifiedAt: string | null;
  verifiedSchemaRevision: number | null;
  verifiedConnectionGeneration: number | null;
  invalidatedReason: string;
  invalidatedAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AkumaSavedQueriesResponse {
  sourceId: string;
  queries: AkumaSavedQuery[];
}

export interface AkumaSavedQueryRun extends AkumaSavedQuery {
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface AkumaCreateAlertRequest {
  name: string;
  targetType: "verified_query" | "metric_definition";
  endpointId: string;
  schedule: "hourly" | "daily" | "weekly";
  conditionType: "threshold_gt" | "threshold_gte" | "threshold_lt" | "threshold_lte" | "pct_change_gt" | "pct_change_lt" | "row_count_gt" | "row_count_eq_zero";
  savedQueryId?: string;
  metricDefinitionId?: string;
  thresholdValue?: number;
  valueColumn?: string;
  cooldownMinutes?: number;
}

export interface AkumaUpdateAlertRequest {
  status: "active" | "paused";
}

export interface AkumaEvaluateAlertRequest {
  dryRun?: boolean;
}

export interface AkumaAlertRule {
  id: string;
  sourceId: string;
  name: string;
  targetType: "verified_query" | "metric_definition";
  endpointId: string;
  schedule: "hourly" | "daily" | "weekly";
  conditionType: "threshold_gt" | "threshold_gte" | "threshold_lt" | "threshold_lte" | "pct_change_gt" | "pct_change_lt" | "row_count_gt" | "row_count_eq_zero";
  cooldownMinutes: number;
  status: "active" | "paused" | "paused_needs_reverify";
  pauseReason: string | null;
  nextRunAt: string;
  lastEvaluatedAt: string | null;
  lastTriggeredAt: string | null;
  lastValue: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  savedQueryId?: string;
  metricDefinitionId?: string;
  thresholdValue?: number;
  valueColumn?: string;
}

export interface AkumaAlertsResponse {
  sourceId: string;
  alerts: AkumaAlertRule[];
}

export interface AkumaAlertEvent {
  id: string;
  ruleId: string;
  status: "evaluated" | "triggered" | "cooldown" | "paused_needs_reverify" | "failed" | "dry_run";
  value: number | null;
  matched: boolean;
  reason: string | null;
  createdAt: string;
  deliveryStatus: "pending" | "delivering" | "delivered" | "failed" | "dead_letter" | null;
  attempts: number;
  lastResponseCode: number | null;
}

export interface AkumaAlertEventsResponse {
  events: AkumaAlertEvent[];
}

/** What a check must get. Only the members that are set are compared, each with the
 * member of the same name in a verification's reply. A list must match the whole
 * list, but `scopeSummary.filters` can name some of the filters. */
export interface AkumaPolicyTestExpectation {
  /** "not_verified" is either "abstained" or "rejected". Use it for SQL that must be withheld. */
  outcome: "verified" | "abstained" | "rejected" | "not_verified";
  /** Required with "abstained" and allowed with nothing else. */
  code?: "tenant_scope_unproven" | "reporting_contract_unproven" | "join_fanout_unproven" | "row_bound_unproven";
  /** With "abstained" only: the reason below `code`, as a report gives it. */
  reason?: string;
  tenantScope?: Partial<Omit<AkumaTenantScopeReceipt, "verified">>;
  reporting?: { checker?: string; timezone?: string; contractHash?: string; rules?: Partial<AkumaReportingReceipt["rules"]> };
  /** Each entry is for the column with its `name`, or with its `index` when it has no `name`. */
  columnMetadata?: (Partial<Omit<AkumaColumnMetadata, "enum" | "unit">> & {
    enum?: Partial<AkumaColumnEnum>;
    unit?: Partial<NonNullable<AkumaColumnMetadata["unit"]>>;
  })[];
  /** A replay adds no limit, so `source` is "saved" for SQL that would verify. */
  rowBound?: Partial<Omit<AkumaRowBound, "rebound">>;
  scopeSummary?: {
    detail?: "full" | "partial" | "minimal";
    complete?: boolean;
    timezone?: string;
    tenant?: { state?: "all_scoped" | "mixed" | "shared_only"; rls?: boolean };
    reads?: { table: string; role: "tenant_column" | "parent_key" | "tenant_schema" | "shared_reference"; instances?: number }[];
    filters?: {
      kind?: "required" | "enum" | "comparison" | "period";
      appliesTo?: string;
      table?: string;
      tenantSchema?: boolean;
      column?: string;
      operator?: string;
      values?: { type?: string; literal?: string; suppressed?: boolean; code?: string; label?: string }[];
      period?: { name?: string; count?: number; unit?: string; andLater?: boolean };
      test?: string;
      expression?: string;
      polarity?: "include" | "exclude";
      excludesEmpty?: boolean;
    }[];
    grouping?: { table?: string; tenantSchema?: boolean; column?: string; bucket?: string; calculated?: boolean }[];
    units?: Partial<AkumaScopeSummaryUnit>[];
    limit?: Partial<AkumaScopeSummary["limit"]>;
  };
}

/** One check: a statement, the test tenant it is for, and what it must get. Use a
 * test tenant and test values, because the SQL is sent as it is. */
export interface AkumaPolicyTestCaseInput {
  /** Your name for the check, unique in a request: a lower-case letter or a digit, then up to
   * 62 of those, `_` and `-`. */
  id: string;
  title?: string;
  sql: string;
  /** Exactly one member. */
  tenant: { tenantValue: string; tenantSchema?: undefined } | { tenantSchema: string; tenantValue?: undefined };
  /** The row limit of the request. The default is 1,000. */
  maxRows?: number;
  rowProbe?: boolean;
  /** The row ceiling of the tenant token, from 1,001 to 100,000. */
  exportMaxRows?: number;
  /** The time zone of the tenant token. PostgreSQL only. */
  timezone?: string;
  expect: AkumaPolicyTestExpectation;
}

/** A check to keep with a source. Kaizen stores all of it as readable text: use a test tenant and
 * test values. It has no member for a question or a result. */
export interface AkumaSavedPolicyTestCaseInput extends Omit<AkumaPolicyTestCaseInput, "id"> {
  /** Your name for the check, unique for the source: a lower-case letter or a digit, then up to 62
   * of those, `_` and `-`. */
  caseKey: string;
  origin: "simulator" | "manual" | "import";
  /** Must be true. It says that the SQL, the title, the tenant and the expectation are test data,
   * and no customer's. */
  testDataAttested: true;
  /** The default is true. A replay of the saved checks leaves out one that is not enabled. */
  enabled?: boolean;
}

/** A check as the server stored it. */
export interface AkumaSavedPolicyTestCase extends AkumaSavedPolicyTestCaseInput {
  id: string;
  title: string;
  rowProbe: boolean;
  enabled: boolean;
  /** What was live when a check of origin "simulator" was saved. Null for any other. */
  capturedPolicyRevision: number | null;
  capturedEngine: string | null;
  createdAt: string;
  updatedAt: string;
}

/** "redacted" repeats no SQL, tenant, title, id, table or column, so the report can go
 * into a build log. "full" also returns what you sent. The default is "redacted". */
export type AkumaPolicyReplayDetail = "redacted" | "full";

export interface AkumaPolicyReplayRequest {
  /** What the checks are judged against. Nothing is stored.
   * - "live" is the stored policy as it is served now.
   * - "candidate" is a policy to try. Without `reportingContract` it keeps the stored contract, and
   *   `null` is none.
   * - "draft" is what activating the draft would save. With `draftVersion` a draft that has changed
   *   since you read it is an HTTP 409.
   * - "revision" is an earlier version exactly as it was saved, with the contract of that time.
   * - "restore_preview" is what restoring that version would save now. `clearTableScopes` says, for
   *   a version without table scopes, whether the restore would drop the live ones. */
  target: { kind: "live" } | {
    kind: "candidate";
    policy: AkumaTenantPolicyInput;
    reportingContract?: AkumaReportingContract | null;
  } | { kind: "draft"; draftId: string; draftVersion?: number } | { kind: "revision"; policyRevision: number } | {
    kind: "restore_preview";
    policyRevision: number;
    clearTableScopes?: boolean;
  };
  /** "inline" has at most 200 checks. "saved" is the enabled ones that are saved for the source, and
   * their `caseKey` is the `id` in a full report. */
  cases: { kind: "inline"; items: AkumaPolicyTestCaseInput[] } | { kind: "saved" };
  /** Also run every check against the stored policy. */
  baseline?: "live";
  detail?: AkumaPolicyReplayDetail;
}

/** Everything that a run needs, without a source. */
export interface AkumaPolicyReplayBundle {
  dialect: "postgres" | "mysql" | "mariadb";
  /** The tables of a schema upload. Their descriptions and examples are not sent. */
  schema: { keyEvidence?: number; tables: AkumaTable[] };
  policy: AkumaTenantPolicyInput;
  reportingContract?: AkumaReportingContract | null;
  /** At most 200 checks. */
  cases: AkumaPolicyTestCaseInput[];
  /** The digests that you expect, as an earlier report gave them. With a digest that differs no check runs. */
  pin?: { schemaDigest?: string; policyDigest?: string; contractHash?: string };
  detail?: AkumaPolicyReplayDetail;
}

/** The engine of the server. Run your checks again when `conformanceDigest` changes. */
export interface AkumaPolicyReplayEngine {
  version: string;
  conformanceDigest: string;
}

/** A problem or a warning of a policy, a contract or a schema. A redacted report
 * counts the notes of each code. A full one has each with its path and text. */
export interface AkumaPolicyReplayNote {
  code: string;
  count?: number;
  path?: string;
  detail?: string;
}

/** A policy with everything its checks were judged against. */
export interface AkumaPolicyReplayTarget {
  kind: string;
  /** "available" when the policy is in force. A "revision" whose reporting contract has changed
   * since is "companion_unavailable", and no check of it has a verdict. */
  state: string;
  dialect: string;
  policyRevision: number | null;
  policyDigest: string | null;
  contractHash: string | null;
  contractSource: string;
  schemaDigest: string | null;
  configDigest: string | null;
  problems?: AkumaPolicyReplayNote[];
  warnings?: AkumaPolicyReplayNote[];
}

export interface AkumaPolicyReplayOutcome {
  /** "unevaluated" is no verdict, and `reason` says why. */
  outcome: string;
  code?: string;
  reason?: string;
  blockReason?: string;
}

/** The result of one check. The members after `mismatches` are in a full report only. */
export interface AkumaPolicyReplayCase {
  /** The position in the request, from 1. */
  ordinal: number;
  verdict: "pass" | "fail" | "unevaluated" | (string & {});
  /** "exposed", for example, is SQL that must be withheld and would verify. */
  classification: "unevaluated" | "exposed" | "lost" | "changed" | "stale" | "fixed" | "mismatch" | "none" | (string & {});
  expected: AkumaPolicyReplayOutcome;
  actual: AkumaPolicyReplayOutcome;
  baselineActual?: AkumaPolicyReplayOutcome;
  baselineUnavailable?: boolean;
  baselineAlsoVerified?: boolean;
  /** `path` is a JSON pointer into `expect`. */
  mismatches: { path: string; expected?: unknown; actual?: unknown }[];
  id?: string;
  title?: string;
  sql?: string;
  sqlSha256?: string;
  tenant?: { tenantValue?: string; tenantSchema?: string };
  asserted?: Record<string, unknown>;
}

/** The result of a run. It is no receipt, and no runner of this SDK accepts it. */
export interface AkumaPolicyReplayReport {
  schema: string;
  generatedAt: string;
  detail: AkumaPolicyReplayDetail;
  engine: AkumaPolicyReplayEngine & { origin: string };
  target: AkumaPolicyReplayTarget;
  baseline?: AkumaPolicyReplayTarget;
  /** Which inputs of the target differ from the baseline's. */
  inputChanges?: { policy: boolean; contract: boolean; schema: boolean };
  summary: {
    /** Only "passed" says that every check is as you expect. */
    state: "invalid" | "unavailable" | "empty" | "incomplete" | "regressed" | "failed" | "passed" | (string & {});
    total: number;
    passed: number;
    failed: number;
    unevaluated: number;
    classes: { exposed: number; lost: number; changed: number; stale: number; fixed: number; mismatch: number; none: number };
  };
  /** One entry for each check, in the order of the request. */
  cases: AkumaPolicyReplayCase[];
  reportTruncated: boolean;
  /** What the result does not say. Show these sentences with it. */
  limitations: string[];
}
