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

export interface AkumaClarificationOption {
  id: string;
  label: string;
  description?: string;
}

export interface AkumaClarification {
  kind?: "metric_proposal" | (string & {});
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
}

export interface AkumaSourceTenantPolicy extends Required<AkumaTenantPolicyInput> {
  sourceId: string;
  policyRevision: number;
  createdAt: string;
  updatedAt: string;
}

export type AkumaTenantTokenRequest = (
  | { tenantValue: string; tenantSchema?: never }
  | { tenantSchema: string; tenantValue?: never }
) & { ttlSeconds?: number };

export interface AkumaTenantTokenResponse {
  sourceId: string;
  mode: AkumaTenantPolicyInput["mode"];
  token: string;
  expiresAt: string;
  policyRevision: number;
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

export interface AkumaTenantScopeReceipt {
  mode: "column_ast" | "column_ast_and_rls" | "schema_per_tenant";
  verified: true;
  scopedTables: number;
  sharedReferenceTables: number;
  rlsArmed: boolean;
  checker: "sql_parser_pg" | "sql_parser_pg+db_txn" | "sql_parser_mysql";
}

export interface AkumaExecuteVerifiedOptions {
  tenantId: string;
  /** PostgreSQL only. MySQL and MariaDB have no row-level security. */
  rlsSetting?: string;
  timeoutMs?: number;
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

export type AkumaVerifiedTxRunner<TRow = Record<string, unknown>> =
  (run: (client: AkumaPgClientLike | AkumaMySqlConnectionLike) => Promise<TRow[]>) => Promise<TRow[]>;

/** The database must match the reply: PostgreSQL, or MySQL and MariaDB for the checker sql_parser_mysql. */
export type AkumaVerifiedExecutor<TRow = Record<string, unknown>> =
  AkumaPgPoolLike | AkumaPgClientLike | AkumaMySqlPoolLike | AkumaMySqlConnectionLike | AkumaVerifiedTxRunner<TRow>;

export interface AkumaInteractiveQueryResponse {
  tenantScope?: AkumaTenantScopeReceipt;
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
}

export interface AkumaSchemaRequest {
  sourceId?: string;
  name?: string;
  dialect: SQLDialect;
  version?: string;
  tables: AkumaTable[];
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
}

export type AkumaSchemaResponse = AkumaSourceMutationResponse;

/** Existing ordinary query requests remain accepted by queryInteractive. */
export interface AkumaInteractiveQueryRequest extends AkumaQueryRequest {
  metricAction?: "teach" | "skip";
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
