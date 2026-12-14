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

export interface AkumaInteractiveQueryResponse {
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

/** A confirmed decode the final executed SQL was proven to apply (value-free). */
export interface AkumaConfirmedSemantic {
  id: string;
  version: number;
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  proofKind: "proven_join" | "proven_literal" | "proven_both" | (string & {});
  confirmedBy: string;
  confirmedAt: string;
  promotionRecordDigest: string;
}
export interface AkumaConfirmedDecodeColumn { sourceSchema: string; sourceTable: string; sourceColumn: string }
/** A confirmed decode that was not used, with a fixed value-free reason. `version`
 * and `target` are present only once the stored row authenticated them. */
export interface AkumaConfirmedDecodeDrift {
  id?: string;
  version?: number;
  target?: AkumaConfirmedDecodeColumn;
  reason: string;
}
export interface AkumaConfirmedDecodeTarget extends AkumaConfirmedDecodeColumn {
  lookupSchema: string;
  lookupTable: string;
  codeColumn: string;
  labelColumn: string;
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
/** An advisory, value-free Check warning; `competingScopeCount`, when present, is at least 1. */
export interface AkumaConfirmedDecodeWarning { code: string; alternateLabelColumns?: string[]; competingScopeCount?: number }
export interface AkumaCheckConfirmedDecodeRequest {
  sourceSchema: string;
  sourceTable: string;
  sourceColumn: string;
  lookupSchema: string;
  lookupTable: string;
  codeColumn: string;
  labelColumn: string;
  scopeColumn?: string;
  categoryOrScope?: string | null;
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
