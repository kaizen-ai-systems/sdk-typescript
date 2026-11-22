export type SQLDialect = "postgres" | "mysql" | "snowflake" | "bigquery";

export type LiveAkumaDialect = "postgres" | "mysql";

export type QueryMode = "sql-only" | "sql-and-results" | "explain";

export type AkumaSourceStatus = "syncing" | "active" | "error" | "schema_too_large";

export interface Guardrails {
  readOnly?: boolean;
  /** Canonical physical names in all modes; empty disables this check.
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

export interface AkumaInteractiveQueryResponse {
  metric?: AkumaMetric;
  status: AkumaInteractiveQueryStatus;
  result?: AkumaQueryResponse;
  clarification?: AkumaClarification;
  provenance?: AkumaProvenance;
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
}

export interface AkumaSourceMutationResponse {
  status: string;
  sourceId?: string;
  source?: AkumaSource;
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
