import { KaizenError } from "../core/errors";
import { HttpClient } from "../core/http";
import {
  AkumaCheckConfirmedDecodeCompatibleResponse,
  AkumaCheckConfirmedDecodeRefusedResponse,
  AkumaSuggestConfirmedDecodesRequest,
  AkumaSuggestConfirmedDecodesResponse,
  AkumaCheckConfirmedDecodeRequest,
  AkumaCheckConfirmedDecodeResponse,
  AkumaClarification,
  AkumaConfirmConfirmedDecodeRequest,
  AkumaConfirmedDecodeDrift,
  AkumaConfirmedDecodeMutationResponse,
  AkumaConfirmedSemantic,
  AkumaListConfirmedDecodesResponse,
  AkumaRevokeConfirmedDecodeRequest,
  AkumaCurationInput,
  AkumaCurationRule,
  AkumaCurationResponse,
  AkumaCreateSavedQueryRequest,
  AkumaUpdateSavedQueryRequest,
  AkumaVerifySavedQueryRequest,
  AkumaRunSavedQueryRequest,
  AkumaSavedQuery,
  AkumaSavedQueriesResponse,
  AkumaSavedQueryRun,
  AkumaCreateAlertRequest,
  AkumaUpdateAlertRequest,
  AkumaEvaluateAlertRequest,
  AkumaAlertRule,
  AkumaAlertsResponse,
  AkumaAlertEvent,
  AkumaAlertEventsResponse,
  AkumaInteractiveQueryRequest,
  AkumaCreateMetricDefinitionRequest,
  AkumaCreateMetricDefinitionResponse,
  AkumaListMetricDefinitionsResponse,
  AkumaForgetMetricDefinitionResponse,
  AkumaCreateSourceRequest,
  AkumaExplainResponse,
  AkumaInteractiveConsumeRequest,
  AkumaExecuteVerifiedOptions,
  AkumaMySqlConnectionLike,
  AkumaMySqlPoolLike,
  AkumaPgClientLike,
  AkumaPgPoolLike,
  AkumaVerifiedExecutor,
  AkumaInteractiveQueryResponse,
  AkumaTenantPolicyInput,
  AkumaSourceTenantPolicy,
  AkumaTenantTokenRequest,
  AkumaTenantTokenResponse,
  AkumaListUnansweredQuestionsRequest,
  AkumaUnansweredQuestionsResponse,
  AkumaProvenance,
  AkumaProvenanceFilter,
  AkumaProvenanceJoin,
  AkumaProvenanceProjection,
  AkumaProvenanceWarning,
  AkumaQueryRequest,
  AkumaQueryResponse,
  AkumaSchemaRequest,
  AkumaSchemaResponse,
  AkumaSourceMutationResponse,
  AkumaSourcesResponse,
  Guardrails,
} from "../types/akuma";

function interactiveResponseErrorData(response: unknown): Record<string, unknown> {
  if (response !== null && typeof response === "object" && !Array.isArray(response)) {
    return response as Record<string, unknown>;
  }
  return { response };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function integerAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min;
}

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function hasMember(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Returns the first of `fields` that is not a non-empty string, if any. */
function missingStringField(entry: Record<string, unknown>, fields: readonly string[]): string | undefined {
  return fields.find((field) => !nonEmptyString(entry[field]));
}

/** Problem with optional string members, if any: each may be omitted, but a
 * present one is a string (never null, which the typed result cannot hold). */
function optionalStringsProblem(field: string, value: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const bad = keys.find((key) => hasMember(value, key) && typeof value[key] !== "string");
  return bad ? `${field}.${bad} must be a string when present` : undefined;
}

const confirmedDecodeColumnFields = ["sourceSchema", "sourceTable", "sourceColumn"] as const;
const confirmedDecodeLookupFields = [
  "lookupSchema",
  "lookupTable",
  "codeColumn",
  "labelColumn",
] as const;
const confirmedDecodeDigestFields = [
  "evidenceDigest",
  "proposalDigest",
  "verificationDigest",
  "objectSchemaFingerprint",
  "targetBindingDigest",
] as const;
const confirmedSemanticStringFields = [
  "id",
  ...confirmedDecodeColumnFields,
  "proofKind",
  "confirmedBy",
  "confirmedAt",
  "promotionRecordDigest",
] as const;

/** Problem with a column object (three non-empty source names), if any. */
function confirmedDecodeColumnProblem(field: string, value: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  if (hasMember(value, "kind") && value.kind !== "lookup_table" && value.kind !== "inline_dictionary") {
    return `${field}.kind must identify a lookup table or inline dictionary`;
  }
  if (value.kind === "inline_dictionary" && hasMember(value, "categoryOrScope")) {
    return `${field} cannot include categoryOrScope for an inline dictionary`;
  }
  const missing = missingStringField(value, confirmedDecodeColumnFields);
  return missing ? `${field}.${missing} must be a non-empty string` : undefined;
}

const inlineEncoder = new TextEncoder();

function validInlineValue(v: unknown, limit: number): boolean {
  return typeof v === "string" && /\P{White_Space}/u.test(v) && !/[\u0000\uD800-\uDFFF]/u.test(v) && inlineEncoder.encode(v).length <= limit;
}

function validInlineDictionary(pairs: unknown): boolean {
  if (!isObject(pairs)) return false;
  const entries = Object.entries(pairs);
  return entries.length >= 1 && entries.length <= 100 && entries.every(([key, value]) => validInlineValue(key, 64) && validInlineValue(value, 128));
}

function confirmedDecodeTargetProblem(field: string, value: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  const problem = confirmedDecodeColumnProblem(field, value);
  if (problem) return problem;
  if (value.kind === "inline_dictionary") {
    return [...confirmedDecodeLookupFields, "scopeColumn"].some((key) => hasMember(value, key))
      ? "inline targets cannot include lookup fields" : undefined;
  }
  const missing = missingStringField(value, confirmedDecodeLookupFields);
  if (missing) return `${field}.${missing} must be a non-empty string`;
  return optionalStringsProblem(field, value, ["scopeColumn"]);
}

/** Problem with an owner selection (codeToMeaning map, required nullable
 * categoryOrScope), if any. */
function confirmedDecodeSelectionProblem(field: string, value: unknown, target: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  if (!isObject(value.codeToMeaning) || Object.values(value.codeToMeaning).some((label) => typeof label !== "string")) {
    return `${field}.codeToMeaning must be an object of strings`;
  }
  if (isObject(target) && target.kind === "inline_dictionary") {
    if (value.categoryOrScope !== null || !validInlineDictionary(value.codeToMeaning)) return "invalid inline selection";
  } else {
    const pairCount = Object.keys(value.codeToMeaning).length;
    if (pairCount < 1 || pairCount > 250) return "lookup selection must contain 1–250 pairs";
  }
  // An omitted categoryOrScope is undefined, which is neither null nor a string.
  if (value.categoryOrScope !== null && typeof value.categoryOrScope !== "string") {
    return `${field}.categoryOrScope must be a string or null`;
  }
  return undefined;
}

/** Problem with a verifier check, if any: non-empty name, outcome and reason
 * and a boolean truncated, all required. */
function confirmedDecodeCheckProblem(entry: unknown): string | undefined {
  if (!isObject(entry)) return "checks entries must be objects";
  const missing = missingStringField(entry, ["name", "outcome", "reason"]);
  if (missing) return `checks entry ${missing} must be a non-empty string`;
  if (typeof entry.truncated !== "boolean") return "checks entry truncated must be a boolean";
  return undefined;
}

/** Problem with a Check warning, if any: a required non-empty code, and when
 * present (never null) an array of strings alternateLabelColumns and an
 * integer competingScopeCount of at least 1. */
function confirmedDecodeWarningProblem(entry: unknown): string | undefined {
  if (!isObject(entry)) return "warnings entries must be objects";
  if (!nonEmptyString(entry.code)) return "warnings entry code must be a non-empty string";
  const columns = entry.alternateLabelColumns;
  if (hasMember(entry, "alternateLabelColumns") && (!Array.isArray(columns) || columns.some((column) => typeof column !== "string"))) {
    return "warnings entry alternateLabelColumns must be an array of strings";
  }
  if (hasMember(entry, "competingScopeCount") && !integerAtLeast(entry.competingScopeCount, 1)) {
    return "warnings entry competingScopeCount must be an integer >= 1";
  }
  if (hasMember(entry, "unusedDeclaredCodeCount") && !integerAtLeast(entry.unusedDeclaredCodeCount, 1)) {
    return "warnings entry unusedDeclaredCodeCount must be an integer >= 1";
  }
  return undefined;
}

/** The first problem among a present array's entries, if any. */
function entriesProblem(value: unknown, problemOf: (entry: unknown) => string | undefined): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const problem = problemOf(entry);
    if (problem) return problem;
  }
  return undefined;
}

/** Problem with a digests object (five required digests, two optional), if any. */
function confirmedDecodeDigestsProblem(field: string, value: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  const missing = missingStringField(value, confirmedDecodeDigestFields);
  if (missing) return `${field}.${missing} must be a non-empty string`;
  return optionalStringsProblem(field, value, ["promotionRecordDigest", "lookupDataSha256"]);
}

/** Problem with a value-free drift entry, if any: a required reason, and id,
 * version and target well-formed whenever present. */
function confirmedDecodeDriftProblem(entry: unknown): string | undefined {
  if (!isObject(entry)) return "entries must be objects";
  if (!nonEmptyString(entry.reason)) return "entry reason must be a non-empty string";
  if (!absent(entry.id) && !nonEmptyString(entry.id)) return "entry id must be a non-empty string";
  if (!absent(entry.version) && !integerAtLeast(entry.version, 1)) return "entry version must be an integer >= 1";
  if (!absent(entry.target)) return confirmedDecodeColumnProblem("entry target", entry.target);
  return undefined;
}

/** A validated drift entry with its tolerated null id, version and target
 * dropped, so the typed result never holds null where it promises undefined. */
function normalizeConfirmedDecodeDrift(entry: unknown): AkumaConfirmedDecodeDrift {
  const drift = { ...(entry as Record<string, unknown>) };
  for (const key of ["id", "version", "target"]) {
    if (drift[key] === null) delete drift[key];
  }
  return drift as unknown as AkumaConfirmedDecodeDrift;
}

/** Problem with a confirmed semantic, if any: all nine members required. */
function confirmedSemanticProblem(entry: unknown): string | undefined {
  if (!isObject(entry)) return "entries must be objects";
  const missing = missingStringField(entry, confirmedSemanticStringFields);
  if (missing) return `entry ${missing} must be a non-empty string`;
  if (!integerAtLeast(entry.version, 1)) return "entry version must be an integer >= 1";
  return undefined;
}

/** Kai v1 confirmed-decode arrays: absent or null stays absent; a present array
 * must hold complete confirmed semantics and well-formed drifts (parity with
 * the Go and Python SDKs and MCP). */
function parseConfirmedDecodeArrays(payloadData: Record<string, unknown>): {
  confirmedSemantics?: AkumaConfirmedSemantic[];
  driftedSemantics?: AkumaConfirmedDecodeDrift[];
} {
  const malformed = (detail: string): KaizenError =>
    new KaizenError(`interactive query response ${detail}`, undefined, "INVALID_RESPONSE", undefined, payloadData);
  const entries = (field: string, problemOf: (entry: unknown) => string | undefined): unknown[] | undefined => {
    const value = payloadData[field];
    if (absent(value)) return undefined;
    if (!Array.isArray(value)) throw malformed(`${field} must be an array`);
    for (const entry of value) {
      const problem = problemOf(entry);
      if (problem) throw malformed(`${field} ${problem}`);
    }
    return value;
  };
  return {
    confirmedSemantics: entries("confirmedSemantics", confirmedSemanticProblem) as AkumaConfirmedSemantic[] | undefined,
    driftedSemantics: entries("driftedSemantics", confirmedDecodeDriftProblem)?.map(normalizeConfirmedDecodeDrift),
  };
}

/** Problem with an abstained envelope, if any. abstained withholds the answer:
 * no confirmed claim, no clarification or provenance member (not even null),
 * and no result except an absent or null one or exactly the server's
 * oversized-replay placeholder: the keys sql (the empty string) and warnings
 * (a non-empty array of non-blank strings), nothing else. */
function abstainedEnvelopeProblem(payloadData: Record<string, unknown>): string | undefined {
  const confirmed = payloadData.confirmedSemantics;
  if (Array.isArray(confirmed) && confirmed.length > 0) return "abstained response must not include confirmedSemantics";
  if (hasMember(payloadData, "clarification")) return "abstained response must not include clarification";
  if (hasMember(payloadData, "provenance")) return "abstained response must not include provenance";
  const result = payloadData.result;
  if (absent(result)) return undefined;
  const placeholder =
    isObject(result) &&
    Object.keys(result).length === 2 &&
    result.sql === "" &&
    Array.isArray(result.warnings) &&
    result.warnings.length > 0 &&
    result.warnings.every(nonEmptyString);
  return placeholder ? undefined : "abstained response must not include an answer-bearing result";
}

function confirmedDecodesPath(sourceId: string, suffix: string): string {
  if (typeof sourceId !== "string" || sourceId.trim().length === 0) {
    throw new KaizenError("sourceId is required", undefined, "INVALID_REQUEST");
  }
  return `/v1/akuma/sources/${encodeURIComponent(sourceId)}/confirmed-decodes${suffix}`;
}

function confirmedDecodeResponseError(response: unknown, detail: string): KaizenError {
  return new KaizenError(
    `confirmed decode response malformed: ${detail}`,
    undefined,
    "INVALID_RESPONSE",
    undefined,
    interactiveResponseErrorData(response),
  );
}

function validSuggestionResponse(value: unknown, req: AkumaSuggestConfirmedDecodesRequest): value is AkumaSuggestConfirmedDecodesResponse {
  if (!isObject(value)) return false;
  if (req.sourceSchema === undefined) {
    const validColumn = (c: unknown): c is Record<string, unknown> =>
      isObject(c) && !missingStringField(c, confirmedDecodeColumnFields) && typeof c.alreadyConfirmed === "boolean";
    return value.mode === "discover" && Object.keys(value).length === 3 &&
      Array.isArray(value.lookupCandidates) && value.lookupCandidates.length <= 25 &&
      value.lookupCandidates.every((c) => validColumn(c) && !missingStringField(c, confirmedDecodeLookupFields) &&
        (c.scopeColumn === undefined || nonEmptyString(c.scopeColumn)) &&
        (c.reason === "foreign_key" || c.reason === "name_match")) &&
      Array.isArray(value.inlineCandidates) && value.inlineCandidates.length <= 25 &&
      value.inlineCandidates.every((c) => validColumn(c) && nonEmptyString(c.sourceType) &&
        integerAtLeast(c.estimatedDistinct, 0) && c.estimatedDistinct <= 100);
  }
  if (value.mode !== "codes" || !Array.isArray(value.codes)) return false;
  if (value.status === "refused") {
    return Object.keys(value).length === 4 && nonEmptyString(value.refusalReason) && value.codes.length === 0;
  }
  return value.status === "ok" && Object.keys(value).length === 8 && nonEmptyString(value.sourceType) &&
    confirmedDecodeColumnFields.every((key) => value[key] === req[key]) && typeof value.alreadyConfirmed === "boolean" &&
    value.codes.length > 0 && value.codes.length <= 100 && new Set(value.codes).size === value.codes.length &&
    value.codes.every((code) => validInlineValue(code, 64));
}

/** Problem with a Check verdict, if any. Every present check and warning entry
 * is complete for any verdict; unknown verdicts otherwise pass through. */
function checkConfirmedDecodeProblem(response: Record<string, unknown>): string | undefined {
  const known = ["DataCompatible", "Contradicted", "Inconclusive"].includes(response.verdict as string);
  if (known && !Array.isArray(response.checks)) return "checks must be an array";
  if (!absent(response.checks) && !Array.isArray(response.checks)) return "checks must be an array";
  if (!absent(response.warnings) && !Array.isArray(response.warnings)) return "warnings must be an array";
  const entryProblem =
    entriesProblem(response.checks, confirmedDecodeCheckProblem) ?? entriesProblem(response.warnings, confirmedDecodeWarningProblem);
  if (entryProblem) return entryProblem;
  if (response.verdict === "DataCompatible") {
    if (!nonEmptyString(response.verificationId)) return "verificationId must be a non-empty string";
    if (!nonEmptyString(response.expiresAt)) return "expiresAt must be a non-empty string";
    if (!integerAtLeast(response.expectedActiveVersion, 0)) return "expectedActiveVersion must be an integer >= 0";
    if (!Array.isArray(response.warnings)) return "warnings must be an array";
    return (
      confirmedDecodeTargetProblem("target", response.target) ??
      confirmedDecodeSelectionProblem("preview", response.preview, response.target) ??
      confirmedDecodeDigestsProblem("digests", response.digests)
    );
  }
  if (response.verdict === "Contradicted" || response.verdict === "Inconclusive") {
    if (!nonEmptyString(response.reason)) return "reason must be a non-empty string";
    if (typeof response.failedCheck !== "string") return "failedCheck must be a string";
    // target is omitted when unresolved; a present one (never null) is complete.
    if (hasMember(response, "target")) return confirmedDecodeTargetProblem("target", response.target);
  }
  return undefined;
}

/** Narrows a Check verdict to DataCompatible, the only confirmable one. */
export function isAkumaCheckDataCompatible(
  response: AkumaCheckConfirmedDecodeResponse,
): response is AkumaCheckConfirmedDecodeCompatibleResponse {
  return response.verdict === "DataCompatible";
}

/** Narrows a Check verdict to a Contradicted or Inconclusive refusal. */
export function isAkumaCheckRefused(
  response: AkumaCheckConfirmedDecodeResponse,
): response is AkumaCheckConfirmedDecodeRefusedResponse {
  return response.verdict === "Contradicted" || response.verdict === "Inconclusive";
}

function parseCheckConfirmedDecodeResponse(response: unknown): AkumaCheckConfirmedDecodeResponse {
  if (!isObject(response) || !nonEmptyString(response.verdict)) {
    throw confirmedDecodeResponseError(response, "missing verdict");
  }
  const problem = checkConfirmedDecodeProblem(response);
  if (problem) throw confirmedDecodeResponseError(response, `${response.verdict} ${problem}`);
  return { ...response, checks: Array.isArray(response.checks) ? response.checks : [] } as unknown as AkumaCheckConfirmedDecodeResponse;
}

function parseConfirmedDecodeMutationResponse(response: unknown): AkumaConfirmedDecodeMutationResponse {
  if (!isObject(response) || !isObject(response.confirmedDecode)) {
    throw confirmedDecodeResponseError(response, "missing confirmedDecode");
  }
  const decode = response.confirmedDecode;
  const missing = missingStringField(decode, ["id", "sourceId", "state", "confirmedAt"]);
  const problem = missing
    ? `confirmedDecode.${missing} must be a non-empty string`
    : !integerAtLeast(decode.version, 1)
      ? "confirmedDecode.version must be an integer >= 1"
      : decode.supersededVersion !== null && !integerAtLeast(decode.supersededVersion, 1)
        ? "confirmedDecode.supersededVersion must be null or an integer >= 1"
        : typeof decode.replayed !== "boolean"
          ? "confirmedDecode.replayed must be a boolean"
          : (optionalStringsProblem("confirmedDecode", decode, ["endedAt", "endReason"]) ??
            confirmedDecodeColumnProblem("confirmedDecode.target", decode.target) ??
            confirmedDecodeDigestsProblem("confirmedDecode.digests", decode.digests));
  if (problem) throw confirmedDecodeResponseError(response, problem);
  return response as unknown as AkumaConfirmedDecodeMutationResponse;
}

/** Problem with a List body, if any: both arrays present, every entry complete. */
function listConfirmedDecodesProblem(response: Record<string, unknown>): string | undefined {
  if (!Array.isArray(response.active) || !Array.isArray(response.drifted)) return "active and drifted must be arrays";
  for (const entry of response.active) {
    if (!isObject(entry)) return "active entries must be objects";
    const missing = missingStringField(entry, ["id", "confirmedAt"]);
    if (missing) return `active entry ${missing} must be a non-empty string`;
    if (!integerAtLeast(entry.version, 1)) return "active entry version must be an integer >= 1";
    const problem =
      confirmedDecodeTargetProblem("active entry target", entry.target) ??
      confirmedDecodeSelectionProblem("active entry selection", entry.selection, entry.target) ??
      confirmedDecodeDigestsProblem("active entry digests", entry.digests);
    if (problem) return problem;
  }
  for (const entry of response.drifted) {
    const problem = confirmedDecodeDriftProblem(entry);
    if (problem) return `drifted ${problem}`;
  }
  return undefined;
}

function sourceItem(id: string): string {
  if (!nonEmptyString(id) || id === "." || id === "..") {
    throw new KaizenError("Invalid resource ID", undefined, "INVALID_REQUEST");
  }
  return encodeURIComponent(id);
}

function tenantPath(sourceId: string, resource: string): string {
  if (!nonEmptyString(sourceId) || sourceId === "." || sourceId === ".." || /[/?#\s]/u.test(sourceId)) {
    throw new KaizenError("invalid sourceId", undefined, "INVALID_REQUEST");
  }
  return `/v1/akuma/sources/${encodeURIComponent(sourceId)}/${resource}`;
}

function validTenantNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && Array.from(value).every(nonEmptyString) &&
    new Set(value).size === value.length;
}

function validTenantPolicy(value: unknown): value is AkumaTenantPolicyInput {
  if (!isObject(value)) return false;
  const { allowedTables = [], sharedReferenceTables = [], sharedReferenceSchemas = [] } = value;
  if (!validTenantNames(allowedTables) || !validTenantNames(sharedReferenceTables) ||
      !validTenantNames(sharedReferenceSchemas)) return false;
  if (value.mode === "column_scope") {
    return nonEmptyString(value.tenantColumn) &&
      (value.tenantValueType === "text" || value.tenantValueType === "uuid" || value.tenantValueType === "int64") &&
      (absent(value.rlsSessionSetting) || nonEmptyString(value.rlsSessionSetting)) &&
      absent(value.tenantSchemaPrefix) && sharedReferenceSchemas.length === 0;
  }
  return value.mode === "schema_per_tenant" &&
    absent(value.tenantColumn) && absent(value.tenantValueType) && absent(value.rlsSessionSetting) &&
    allowedTables.length === 0 && sharedReferenceTables.length === 0 &&
    (absent(value.tenantSchemaPrefix) || nonEmptyString(value.tenantSchemaPrefix));
}

function parseTenantPolicy(value: unknown): AkumaSourceTenantPolicy {
  if (!isObject(value) || !validTenantPolicy(value) || !integerAtLeast(value.policyRevision, 1) ||
      missingStringField(value, ["sourceId", "createdAt", "updatedAt"]) ||
      ["tenantColumn", "tenantValueType", "rlsSessionSetting", "tenantSchemaPrefix"].some(
        (key) => !hasMember(value, key) || value[key] === undefined,
      ) ||
      !value.allowedTables || !value.sharedReferenceTables || !value.sharedReferenceSchemas) {
    throw new KaizenError("invalid tenant policy response", undefined, "INVALID_RESPONSE");
  }
  return value as unknown as AkumaSourceTenantPolicy;
}

function validUnansweredWindow(value: unknown): value is AkumaUnansweredQuestionsResponse["window"] {
  return value === "24h" || value === "7d" || value === "30d";
}

function validUnansweredQuestions(value: unknown): value is AkumaUnansweredQuestionsResponse {
  return isObject(value) && nonEmptyString(value.sourceId) && validUnansweredWindow(value.window) &&
    integerAtLeast(value.totalUnanswered, 0) && Array.isArray(value.questions) &&
    value.questions.every((q) => isObject(q) && typeof q.promptSha256 === "string" &&
      integerAtLeast(q.count, 1) && integerAtLeast(q.distinctTenantCount, 0) &&
      typeof q.reason === "string" && typeof q.scoped === "boolean" && nonEmptyString(q.lastSeenAt) &&
      (q.samplePrompt === null || (!q.scoped && typeof q.samplePrompt === "string")));
}

function validTenantScope(value: unknown): boolean {
  return isObject(value) && value.verified === true &&
    (value.mode === "column_ast" || value.mode === "column_ast_and_rls" || value.mode === "schema_per_tenant") &&
    value.rlsArmed === (value.mode === "column_ast_and_rls") &&
    (!value.rlsArmed || value.checker === "sql_parser_pg+db_txn") &&
    (value.checker === "sql_parser_pg" || value.checker === "sql_parser_pg+db_txn" || value.checker === "sql_parser_mysql") &&
    integerAtLeast(value.scopedTables, 0) && integerAtLeast(value.sharedReferenceTables, 0);
}

interface MySqlConfig {
  multipleStatements?: boolean;
  clientFlags?: number;
  queryFormat?: unknown;
}

const MYSQL_MULTI_STATEMENTS = 1 << 16;

// Drivers using the simple query protocol run every statement in the text, so a
// second one could end the read-only transaction. Refuse any semicolon that is
// not a single terminator, including one inside a literal.
function singleStatement(text: string): string {
  const sql = text.trim().replace(/;$/, "").trim();
  if (sql === "" || sql.includes(";")) {
    throw new KaizenError("Expected exactly one SQL statement", undefined, "INVALID_REQUEST");
  }
  return sql;
}

// These modes read valid SQL differently from the checker. ANSI_QUOTES and
// NO_BACKSLASH_ESCAPES are harmless: checked SQL has neither character.
const MYSQL_FORBIDDEN_MODE = /ORACLE|PIPES_AS_CONCAT|HIGH_NOT_PRECEDENCE/i;

// Outside string literals and quoted names, verified MySQL SQL has no comment,
// no other quote and no ||, && or ! except in !=. A backslash changes where a
// literal ends in some modes.
function checkMySqlText(sql: string): void {
  if (sql.includes("\\") || /["#'`]|--|\/\*|\|\||&&|!(?!=)/.test(sql.replace(/'[^']*'|`[A-Za-z0-9_]+`/g, "x"))) {
    throw new KaizenError("SQL contains a comment, backslash, quote or operator that verified MySQL SQL never has",
      undefined, "INVALID_REQUEST");
  }
}

// Invariants:
//  1. SET TRANSACTION fails with 1568 inside a transaction, before anything
//     could commit or roll back the caller's work.
//  2. The SQL runs unchanged between START TRANSACTION READ ONLY and ROLLBACK.
//  3. The connection leaves with its own timeout restored, or destroyed.
async function executeVerifiedMySql<TRow>(
  sql: string, timeoutMs: number, executor: AkumaVerifiedExecutor<TRow>,
): Promise<TRow[]> {
  const invalid = (message: string) => new KaizenError(message, undefined, "INVALID_REQUEST");
  const checkConfig = (config: MySqlConfig | undefined) => {
    if (config?.multipleStatements || (Number(config?.clientFlags) & MYSQL_MULTI_STATEMENTS) !== 0) {
      throw invalid("Refusing a MySQL connection with multipleStatements enabled");
    }
    // mysql2 sends the text this function returns, not the SQL it is given.
    if (typeof config?.queryFormat === "function") {
      throw invalid("Refusing a MySQL connection with a custom queryFormat");
    }
  };
  let destroyed = false;
  const run = async (client: AkumaPgClientLike | AkumaMySqlConnectionLike): Promise<TRow[]> => {
    const conn = client as AkumaMySqlConnectionLike & {
      promise?: unknown; config?: MySqlConfig; connection?: { config?: MySqlConfig };
    };
    // mysql2's callback API has promise(), which returns the usable object.
    if (typeof conn?.query !== "function" || typeof conn.destroy !== "function" || typeof conn.promise === "function") {
      throw invalid("Expected a mysql2/promise connection");
    }
    checkConfig(conn.config ?? conn.connection?.config);
    const query = async (text: string): Promise<{ rows: Record<string, unknown>[]; fields: { name: string }[] }> => {
      // Connection defaults can reshape rows and round large BIGINT values.
      const reply: unknown = await conn.query({
        sql: text, values: [], rowsAsArray: false, nestTables: false, supportBigNumbers: true,
      });
      if (!Array.isArray(reply)) throw invalid("Expected a mysql2/promise connection");
      return { rows: reply[0], fields: reply[1] };
    };
    const read = async (text: string): Promise<string[]> =>
      Object.values((await query(text)).rows?.[0] ?? {}).map(String);
    const destroy = () => {
      destroyed = true;
      try {
        conn.destroy();
      } catch {
        // The connection is already unusable.
      }
    };

    // Alone, because PostgreSQL also answers it.
    const [version = ""] = await read("SELECT VERSION()");
    const mariadb = /mariadb/i.test(version);
    const [, major, minor] = (/^(?:5\.5\.5-)?(\d+)\.(\d+)/.exec(version) ?? []).map(Number);
    if (!(mariadb ? major > 10 || (major === 10 && minor >= 6) : major >= 8)) {
      throw invalid("This reply requires MySQL 8.0 or MariaDB 10.6 or later");
    }
    const variable = mariadb ? "max_statement_time" : "max_execution_time";
    const [sqlMode = "", clientCharset = "", connectionCharset = "", saved = ""] = await read(
      `SELECT @@session.sql_mode, @@character_set_client, @@character_set_connection, @@session.${variable}`);
    const [mode] = MYSQL_FORBIDDEN_MODE.exec(sqlMode) ?? [];
    if (mode) throw invalid(`Refusing a MySQL connection in sql_mode ${mode.toUpperCase()}`);
    if (/[^\x00-\x7f]/.test(sql) && ![clientCharset, connectionCharset].every(name => /^utf8/i.test(name))) {
      throw invalid("Non-ASCII SQL requires a utf8mb4 MySQL connection");
    }
    // MariaDB counts seconds to the microsecond, MySQL whole milliseconds.
    if (!(mariadb ? /^\d{1,8}(\.\d{1,6})?$/ : /^\d{1,10}$/).test(saved)) {
      throw invalid(`Cannot read ${variable} from the MySQL connection`);
    }
    const requested = mariadb ? timeoutMs / 1000 : timeoutMs;
    const limit = Number(saved) > 0 && Number(saved) < requested ? saved : mariadb ? requested.toFixed(3) : timeoutMs;

    try {
      await query("SET TRANSACTION READ ONLY");
    } catch (error) {
      if ((error as { errno?: unknown } | null)?.errno === 1568) {
        throw invalid("Connection must be idle before executeVerified");
      }
      destroy();
      throw error;
    }
    let rows: TRow[] = [];
    let failure: { error: unknown } | undefined;
    try {
      await query("START TRANSACTION READ ONLY");
      await query(`SET SESSION ${variable} = ${limit}`);
      const result = await query(sql);
      if (!Array.isArray(result.rows) || !Array.isArray(result.fields)) {
        throw new KaizenError("Query returned no result set", undefined, "INVALID_RESPONSE");
      }
      if (new Set(result.fields.map(field => field.name)).size !== result.fields.length) {
        throw new KaizenError("Query returned duplicate column names", undefined, "INVALID_RESPONSE");
      }
      rows = result.rows as TRow[];
    } catch (error) {
      failure = { error };
    }
    try {
      await query("ROLLBACK");
      await query(`SET SESSION ${variable} = ${saved}`);
    } catch (rollbackError) {
      destroy();
      if (!failure) throw rollbackError;
      if (typeof failure.error === "object" && failure.error !== null) {
        Reflect.defineProperty(failure.error, "rollbackError", { value: rollbackError, configurable: true });
      }
    }
    if (failure) throw failure.error;
    return rows;
  };

  if (typeof executor === "function") return executor(run);
  const pool = (executor ?? {}) as Partial<AkumaMySqlPoolLike> & {
    promise?: unknown; pool?: { config?: { connectionConfig?: MySqlConfig } };
  };
  if (typeof pool.getConnection !== "function") return run(executor as AkumaMySqlConnectionLike);
  // Without its callback, the callback API's getConnection() throws later, outside this call.
  if (typeof pool.promise === "function") throw invalid("Expected a mysql2/promise pool");
  checkConfig(pool.pool?.config?.connectionConfig);
  const conn = await (executor as AkumaMySqlPoolLike).getConnection();
  let rows: TRow[];
  try {
    rows = await run(conn);
  } catch (error) {
    try {
      if (!destroyed) conn.release?.();
    } catch {
      // The query error explains the failure. Keep it.
    }
    throw error;
  }
  conn.release?.();
  return rows;
}

function parseAkumaInteractiveResponse(response: unknown): AkumaInteractiveQueryResponse {
  const responseData = interactiveResponseErrorData(response);
  if (!isObject(response)) {
    throw new KaizenError(
      "interactive query response must be an object",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      responseData,
    );
  }
  const payload = response as unknown as AkumaInteractiveQueryResponse;
  const payloadData = response as Record<string, unknown>;
  const hasResult = Object.prototype.hasOwnProperty.call(payloadData, "result");
  const hasClarification = Object.prototype.hasOwnProperty.call(payloadData, "clarification");
  const normalized: AkumaInteractiveQueryResponse = {
    ...payload,
    result: payload.result ?? undefined,
    clarification: payload.clarification ?? undefined,
    provenance: payload.provenance ?? undefined,
    rawResponse: payloadData,
  };
  if (typeof payload.status !== "string" || payload.status.trim().length === 0) {
    throw new KaizenError(
      "interactive query response missing status",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  if ((hasMember(payloadData, "code") && typeof payload.code !== "string") ||
      (payload.status === "completed" && payload.code === "tenant_scope_unproven")) {
    throw new KaizenError("invalid interactive response code", undefined, "INVALID_RESPONSE", undefined, payloadData);
  }
  if (hasMember(payloadData, "tenantScope") &&
      (payload.status !== "completed" || payload.code || !validTenantScope(payload.tenantScope))) {
    throw new KaizenError("invalid interactive tenantScope", undefined, "INVALID_RESPONSE", undefined, payloadData);
  }
  // abstained may carry `result: null`; abstainedEnvelopeProblem below owns
  // every abstained result shape.
  if (hasResult && !isObject(payload.result) && !(payload.status === "abstained" && payloadData.result === null)) {
    throw new KaizenError(
      "interactive query response result must be an object",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  if ((payload.status === "completed" || payload.status === "rejected") && !hasResult) {
    throw new KaizenError(
      "interactive query response missing result",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  if (
    payload.status === "rejected" &&
    (payload.result === undefined ||
      typeof payload.result.error !== "string" ||
      payload.result.error.trim().length === 0)
  ) {
    throw new KaizenError(
      "interactive query rejected response missing error",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  if (
    payload.status === "completed" &&
    typeof payload.result?.error === "string" &&
    payload.result.error.trim().length > 0
  ) {
    throw new KaizenError(
      "interactive query completed response must not include error",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  if (hasClarification && !isObject(payload.clarification)) {
    throw new KaizenError(
      "interactive query response clarification must be an object",
      undefined,
      "INVALID_RESPONSE",
      undefined,
      payloadData,
    );
  }
  // PR 1c: provenance is defined only for completed results. It is strictly
  // shape-checked only there, so a future status can reshape the field without
  // breaking older SDKs (same forward-compat scoping as the Go and Python
  // SDKs); on other statuses the typed field is dropped and the raw envelope
  // preserves it for inspection.
  const hasProvenance = Object.prototype.hasOwnProperty.call(payloadData, "provenance");
  if (payload.status === "completed") {
    if (hasProvenance && payloadData.provenance !== null) {
      if (!isObject(payloadData.provenance)) {
        throw new KaizenError(
          "interactive query response provenance must be an object",
          undefined,
          "INVALID_RESPONSE",
          undefined,
          payloadData,
        );
      }
      // provenanceFidelity is the load-bearing field — without it a client
      // cannot tell full from limited provenance.
      const rawProvenance = payloadData.provenance as Record<string, unknown>;
      const fidelity = rawProvenance.provenanceFidelity;
      if (typeof fidelity !== "string" || fidelity.trim().length === 0) {
        throw new KaizenError(
          "interactive query response provenance missing provenanceFidelity",
          undefined,
          "INVALID_RESPONSE",
          undefined,
          payloadData,
        );
      }
      // Contract: absent arrays normalize to empty; PRESENT contents must be
      // well-typed and fail closed otherwise — parity with the Go SDK's typed
      // unmarshal, which rejects off-type fields (Claude rounds 1 M1 + 3 F2).
      const provenanceMalformed = (detail: string): KaizenError =>
        new KaizenError(
          `interactive query response provenance malformed: ${detail}`,
          undefined,
          "INVALID_RESPONSE",
          undefined,
          payloadData,
        );
      const stringArray = (field: string, value: unknown): string[] => {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
          throw provenanceMalformed(`${field} must be an array of strings`);
        }
        return value as string[];
      };
      const objectArray = <T>(field: string, value: unknown): T[] => {
        if (value === undefined || value === null) return [];
        if (!Array.isArray(value) || value.some((item) => !isObject(item))) {
          throw provenanceMalformed(`${field} must be an array of objects`);
        }
        return value as T[];
      };
      const rawAggregations = rawProvenance.aggregations;
      if (rawAggregations !== undefined && rawAggregations !== null && !isObject(rawAggregations)) {
        throw provenanceMalformed("aggregations must be an object");
      }
      const aggregations = (rawAggregations ?? {}) as Record<string, unknown>;
      normalized.provenance = {
        ...(rawProvenance as unknown as AkumaProvenance),
        tables: stringArray("tables", rawProvenance.tables),
        joins: objectArray<AkumaProvenanceJoin>("joins", rawProvenance.joins),
        filters: objectArray<AkumaProvenanceFilter>("filters", rawProvenance.filters),
        projections: objectArray<AkumaProvenanceProjection>("projections", rawProvenance.projections),
        warnings: objectArray<AkumaProvenanceWarning>("warnings", rawProvenance.warnings),
        aggregations: {
          groupBy: stringArray("aggregations.groupBy", aggregations.groupBy),
          functions: stringArray("aggregations.functions", aggregations.functions),
        },
      };
    }
  } else if (hasProvenance) {
    normalized.provenance = undefined;
  }
  // Kai v1: the confirmed-decode arrays are defined only for completed,
  // rejected and abstained; like provenance, other statuses keep them on the
  // raw envelope alone.
  if (payload.status === "completed" || payload.status === "rejected" || payload.status === "abstained") {
    const { confirmedSemantics, driftedSemantics } = parseConfirmedDecodeArrays(payloadData);
    normalized.confirmedSemantics = confirmedSemantics;
    normalized.driftedSemantics = driftedSemantics;
    // The server attaches confirmed claims only to completed executions.
    const statusProblem =
      payload.status === "abstained"
        ? abstainedEnvelopeProblem(payloadData)
        : payload.status === "rejected" && confirmedSemantics && confirmedSemantics.length > 0
          ? "rejected response must not include confirmedSemantics"
          : undefined;
    if (statusProblem) {
      throw new KaizenError(
        `interactive query ${statusProblem}`,
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
  } else {
    normalized.confirmedSemantics = undefined;
    normalized.driftedSemantics = undefined;
  }
  if (payload.status === "needs_clarification") {
    if (!hasClarification || !isObject(payload.clarification)) {
      throw new KaizenError(
        "interactive query needs_clarification response missing clarification",
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
    const cl = payload.clarification as AkumaClarification;
    if (typeof cl.clarificationToken !== "string" || cl.clarificationToken.trim().length === 0) {
      throw new KaizenError(
        "interactive query needs_clarification response missing clarificationToken",
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
    if (typeof cl.question !== "string" || cl.question.trim().length === 0) {
      throw new KaizenError(
        "interactive query needs_clarification response missing question",
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
    if (!Array.isArray(cl.options) || cl.options.length < 2 || cl.options.length > 4) {
      throw new KaizenError(
        "interactive query needs_clarification response requires 2-4 options",
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
    for (const opt of cl.options) {
      if (
        !isObject(opt) ||
        typeof opt.id !== "string" ||
        opt.id.trim().length === 0 ||
        typeof opt.label !== "string" ||
        opt.label.trim().length === 0
      ) {
        throw new KaizenError(
          "interactive query needs_clarification option missing id or label",
          undefined,
          "INVALID_RESPONSE",
          undefined,
          payloadData,
        );
      }
    }
    if (typeof cl.expiresAt !== "string" || cl.expiresAt.trim().length === 0) {
      throw new KaizenError(
        "interactive query needs_clarification response missing expiresAt",
        undefined,
        "INVALID_RESPONSE",
        undefined,
        payloadData,
      );
    }
  }
  return normalized;
}

export class AkumaClient {
  constructor(private http: HttpClient) {}

  /** Translate natural language to SQL */
  async query(req: AkumaQueryRequest): Promise<AkumaQueryResponse> {
    // The legacy route takes no metricAction: send a copy without it, leaving
    // the caller's object and every other member unchanged.
    const body: Partial<AkumaInteractiveQueryRequest> = { ...req };
    delete body.metricAction;
    return this.http.post<AkumaQueryResponse>("/v1/akuma/query", body);
  }

  /** Run a fresh query through the interactive Akuma protocol. To consume a
   * needs_clarification response, use consumeClarification. */
  async queryInteractive(req: AkumaInteractiveQueryRequest): Promise<AkumaInteractiveQueryResponse> {
    const response = await this.http.post<unknown>("/v1/akuma/queries/interactive", req);
    return parseAkumaInteractiveResponse(response);
  }

  /** Execute an unmodified, tenant-scoped API reply on an idle local connection
   * to PostgreSQL, MySQL or MariaDB. The reply's checker selects the database. */
  async executeVerified<TRow = Record<string, unknown>>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaVerifiedExecutor<TRow>,
    options: AkumaExecuteVerifiedOptions,
  ): Promise<TRow[]> {
    const scope = reply?.tenantScope;
    if (reply?.status !== "completed" || (reply.code !== undefined && reply.code !== "") ||
        (reply.result?.error !== undefined && reply.result.error !== "") ||
        !nonEmptyString(reply.result?.sql) || !scope || !validTenantScope(scope) ||
        (scope.scopedTables === 0 && scope.sharedReferenceTables === 0)) {
      throw new KaizenError("Expected completed SQL with a verified tenant scope", undefined, "INVALID_REQUEST");
    }
    const sql = singleStatement(reply.result.sql);
    const mysql = scope.checker === "sql_parser_mysql";
    if (mysql) checkMySqlText(sql);
    const { tenantId, rlsSetting, timeoutMs = 5000 } = options ?? {};
    if (!nonEmptyString(tenantId) || tenantId.includes("\0")) {
      throw new KaizenError("Invalid tenantId", undefined, "INVALID_REQUEST");
    }
    if (!integerAtLeast(timeoutMs, 1) || timeoutMs > 300000) {
      throw new KaizenError("Invalid timeoutMs", undefined, "INVALID_REQUEST");
    }
    if (rlsSetting !== undefined && rlsSetting !== "" &&
        (typeof rlsSetting !== "string" || !/^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$/.test(rlsSetting))) {
      throw new KaizenError("Invalid rlsSetting", undefined, "INVALID_REQUEST");
    }
    if (scope.rlsArmed && !rlsSetting) {
      throw new KaizenError("rlsSetting is required for a reply verified with RLS", undefined, "INVALID_REQUEST");
    }
    if (mysql) {
      if (rlsSetting) throw new KaizenError("rlsSetting is PostgreSQL only", undefined, "INVALID_REQUEST");
      return executeVerifiedMySql(sql, timeoutMs, executor);
    }

    let releaseErr: Error | boolean | undefined;
    const run = async (client: AkumaPgClientLike): Promise<TRow[]> => {
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [timeoutMs + "ms"]);
        if (rlsSetting) {
          await client.query("SELECT pg_catalog.set_config($1, $2, true)", [rlsSetting, tenantId]);
        }
        const { rows, fields } = await client.query<TRow>(sql);
        // Row objects keep only the last value of a repeated column name.
        if (fields && new Set(fields.map(field => field.name)).size !== fields.length) {
          throw new KaizenError("Query returned duplicate column names", undefined, "INVALID_RESPONSE");
        }
        await client.query("COMMIT");
        return rows;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // Discard a pooled connection whose transaction state is unknown, and
          // tell callers who own the connection without replacing their error.
          releaseErr = rollbackError instanceof Error ? rollbackError : true;
          if (typeof error === "object" && error !== null) {
            Reflect.defineProperty(error, "rollbackError", { value: rollbackError, configurable: true });
          }
        }
        throw error;
      }
    };
    if (typeof executor === "function") return executor(client => run(client as AkumaPgClientLike));
    // pg's Client and PoolClient also expose connect(), but it fails once they
    // are connected. Of the types with query(), only Pool has totalCount.
    const target = (executor ?? {}) as Partial<AkumaPgPoolLike & AkumaPgClientLike> & { totalCount?: unknown };
    const direct = typeof target.query === "function";
    if (typeof target.connect === "function" && (!direct || typeof target.totalCount === "number")) {
      const client = await (executor as AkumaPgPoolLike).connect();
      let rows: TRow[];
      try {
        rows = await run(client);
      } catch (error) {
        try {
          client.release?.(releaseErr);
        } catch {
          // The query error explains the failure. Keep it.
        }
        throw error;
      }
      client.release?.();
      return rows;
    }
    if (direct) return run(executor as AkumaPgClientLike);
    throw new KaizenError("Invalid PostgreSQL executor", undefined, "INVALID_REQUEST");
  }

  /** Consume a previously-issued clarification by selecting one of the offered
   * options. idempotencyKey is required and is sent as the Idempotency-Key
   * header — first successful consume wins; same-key retries replay the
   * persisted result; different-key retries are rejected with a 409. */
  async consumeClarification(req: AkumaInteractiveConsumeRequest): Promise<AkumaInteractiveQueryResponse> {
    if (!req || typeof req.clarificationToken !== "string" || req.clarificationToken.trim().length === 0) {
      throw new KaizenError("clarificationToken is required", undefined, "INVALID_REQUEST");
    }
    if (typeof req.optionId !== "string" || req.optionId.trim().length === 0) {
      throw new KaizenError("optionId is required", undefined, "INVALID_REQUEST");
    }
    if (typeof req.idempotencyKey !== "string" || req.idempotencyKey.trim().length === 0) {
      throw new KaizenError("idempotencyKey is required for consume", undefined, "INVALID_REQUEST");
    }
    const response = await this.http.request<unknown>(
      "POST",
      "/v1/akuma/queries/interactive",
      {
        clarificationToken: req.clarificationToken,
        optionId: req.optionId,
      },
      { "Idempotency-Key": req.idempotencyKey },
    );
    return parseAkumaInteractiveResponse(response);
  }

  async listCuration(sourceId: string): Promise<AkumaCurationResponse> {
    const path = tenantPath(sourceId, "curation");
    return this.http.request<AkumaCurationResponse>("GET", path);
  }

  async upsertCurationRule(sourceId: string, request: AkumaCurationInput): Promise<AkumaCurationRule> {
    const path = tenantPath(sourceId, "curation");
    return this.http.request<AkumaCurationRule>("PUT", path, request);
  }

  async deleteCurationRule(sourceId: string, ruleId: string): Promise<void> {
    const path = tenantPath(sourceId, "curation") + "/" + sourceItem(ruleId);
    return this.http.deleteNoContent(path);
  }

  async listSavedQueries(sourceId: string): Promise<AkumaSavedQueriesResponse> {
    const path = tenantPath(sourceId, "saved-queries");
    return this.http.request<AkumaSavedQueriesResponse>("GET", path);
  }

  async createSavedQuery(sourceId: string, request: AkumaCreateSavedQueryRequest): Promise<AkumaSavedQuery> {
    const path = tenantPath(sourceId, "saved-queries");
    return this.http.request<AkumaSavedQuery>("POST", path, request);
  }

  async updateSavedQuery(sourceId: string, queryId: string, request: AkumaUpdateSavedQueryRequest): Promise<AkumaSavedQuery> {
    const path = tenantPath(sourceId, "saved-queries") + "/" + sourceItem(queryId);
    return this.http.request<AkumaSavedQuery>("PATCH", path, request);
  }

  async deleteSavedQuery(sourceId: string, queryId: string): Promise<void> {
    const path = tenantPath(sourceId, "saved-queries") + "/" + sourceItem(queryId);
    return this.http.deleteNoContent(path);
  }

  async verifySavedQuery(sourceId: string, queryId: string, request?: AkumaVerifySavedQueryRequest): Promise<AkumaSavedQuery> {
    const path = tenantPath(sourceId, "saved-queries") + "/" + sourceItem(queryId) + "/verify";
    return this.http.request<AkumaSavedQuery>("POST", path, request ?? {});
  }

  async unverifySavedQuery(sourceId: string, queryId: string): Promise<AkumaSavedQuery> {
    const path = tenantPath(sourceId, "saved-queries") + "/" + sourceItem(queryId) + "/unverify";
    return this.http.request<AkumaSavedQuery>("POST", path);
  }

  async runSavedQuery(sourceId: string, queryId: string, request?: AkumaRunSavedQueryRequest): Promise<AkumaSavedQueryRun> {
    const path = tenantPath(sourceId, "saved-queries") + "/" + sourceItem(queryId) + "/run";
    return this.http.request<AkumaSavedQueryRun>("POST", path, request ?? {});
  }

  async listAlerts(sourceId: string): Promise<AkumaAlertsResponse> {
    const path = tenantPath(sourceId, "alerts");
    return this.http.request<AkumaAlertsResponse>("GET", path);
  }

  async createAlert(sourceId: string, request: AkumaCreateAlertRequest): Promise<AkumaAlertRule> {
    const path = tenantPath(sourceId, "alerts");
    return this.http.request<AkumaAlertRule>("POST", path, request);
  }

  async updateAlert(sourceId: string, alertId: string, request: AkumaUpdateAlertRequest): Promise<AkumaAlertRule> {
    const path = tenantPath(sourceId, "alerts") + "/" + sourceItem(alertId);
    return this.http.request<AkumaAlertRule>("PATCH", path, request);
  }

  async deleteAlert(sourceId: string, alertId: string): Promise<void> {
    const path = tenantPath(sourceId, "alerts") + "/" + sourceItem(alertId);
    return this.http.deleteNoContent(path);
  }

  async listAlertEvents(sourceId: string, alertId: string): Promise<AkumaAlertEventsResponse> {
    const path = tenantPath(sourceId, "alerts") + "/" + sourceItem(alertId) + "/events";
    return this.http.request<AkumaAlertEventsResponse>("GET", path);
  }

  async evaluateAlert(sourceId: string, alertId: string, request?: AkumaEvaluateAlertRequest): Promise<AkumaAlertEvent> {
    const path = tenantPath(sourceId, "alerts") + "/" + sourceItem(alertId) + "/evaluate";
    return this.http.request<AkumaAlertEvent>("POST", path, request ?? {});
  }

  async createMetricDefinition(req: AkumaCreateMetricDefinitionRequest): Promise<AkumaCreateMetricDefinitionResponse> {
    if (!req || typeof req.idempotencyKey !== "string" || req.idempotencyKey.trim() === "") {
      throw new KaizenError("idempotencyKey is required", undefined, "INVALID_REQUEST");
    }
    const { idempotencyKey, ...body } = req;
    return this.http.request<AkumaCreateMetricDefinitionResponse>("POST", "/v1/akuma/metric-definitions", body, { "Idempotency-Key": idempotencyKey });
  }

  async listMetricDefinitions(sourceId: string): Promise<AkumaListMetricDefinitionsResponse> {
    return this.http.get<AkumaListMetricDefinitionsResponse>(`/v1/akuma/metric-definitions?sourceId=${encodeURIComponent(sourceId)}`);
  }

  async forgetMetricDefinition(id: string): Promise<AkumaForgetMetricDefinitionResponse> {
    return this.http.request<AkumaForgetMetricDefinitionResponse>("DELETE", `/v1/akuma/metric-definitions/${encodeURIComponent(id)}`);
  }

  async getTenantPolicy(sourceId: string): Promise<AkumaSourceTenantPolicy> {
    return parseTenantPolicy(await this.http.get(tenantPath(sourceId, "tenant-policy")));
  }

  async upsertTenantPolicy(sourceId: string, policy: AkumaTenantPolicyInput): Promise<AkumaSourceTenantPolicy> {
    const path = tenantPath(sourceId, "tenant-policy");
    if (!validTenantPolicy(policy)) {
      throw new KaizenError("invalid tenant policy", undefined, "INVALID_REQUEST");
    }
    // Only send writable fields, even when the caller passes a previously read policy.
    const { mode, tenantColumn, tenantValueType, rlsSessionSetting, allowedTables,
      sharedReferenceTables, tenantSchemaPrefix, sharedReferenceSchemas } = policy;
    return parseTenantPolicy(await this.http.request("PUT", path, {
      mode, tenantColumn, tenantValueType, rlsSessionSetting, allowedTables,
      sharedReferenceTables, tenantSchemaPrefix, sharedReferenceSchemas,
    }));
  }

  async deleteTenantPolicy(sourceId: string): Promise<void> {
    await this.http.deleteNoContent(tenantPath(sourceId, "tenant-policy"));
  }

  async mintTenantToken(sourceId: string, req: AkumaTenantTokenRequest): Promise<AkumaTenantTokenResponse> {
    const path = tenantPath(sourceId, "tenant-tokens");
    if (!isObject(req) ||
        !((nonEmptyString(req.tenantValue) && req.tenantSchema === undefined) ||
          (nonEmptyString(req.tenantSchema) && req.tenantValue === undefined)) ||
        (req.ttlSeconds !== undefined && (!integerAtLeast(req.ttlSeconds, 60) || req.ttlSeconds > 86400))) {
      throw new KaizenError("invalid tenant token request", undefined, "INVALID_REQUEST");
    }
    const { tenantValue, tenantSchema, ttlSeconds } = req;
    const token = await this.http.post<unknown>(path, { tenantValue, tenantSchema, ttlSeconds });
    if (!isObject(token) || typeof token.token !== "string" || !token.token.startsWith("kzt_v1.") ||
        missingStringField(token, ["sourceId", "expiresAt"]) ||
        !integerAtLeast(token.policyRevision, 1) || (token.mode !== "column_scope" && token.mode !== "schema_per_tenant")) {
      throw new KaizenError("invalid tenant token response", undefined, "INVALID_RESPONSE");
    }
    return token as unknown as AkumaTenantTokenResponse;
  }

  async listUnansweredQuestions(
    sourceId: string, filters: AkumaListUnansweredQuestionsRequest = {},
  ): Promise<AkumaUnansweredQuestionsResponse> {
    const path = tenantPath(sourceId, "unanswered-questions");
    if (!isObject(filters) ||
        (filters.window !== undefined && !validUnansweredWindow(filters.window)) ||
        (filters.scope !== undefined && filters.scope !== "all" && filters.scope !== "scoped" && filters.scope !== "unscoped") ||
        (filters.limit !== undefined && (!integerAtLeast(filters.limit, 1) || filters.limit > 100))) {
      throw new KaizenError("invalid unanswered questions filters", undefined, "INVALID_REQUEST");
    }
    const params = new URLSearchParams();
    if (filters.window !== undefined) params.set("window", filters.window);
    if (filters.scope !== undefined) params.set("scope", filters.scope);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));
    const query = params.toString();
    const result = await this.http.get<unknown>(query ? `${path}?${query}` : path);
    if (!validUnansweredQuestions(result)) {
      throw new KaizenError("invalid unanswered questions response", undefined, "INVALID_RESPONSE");
    }
    return result;
  }

  /** Discover catalog candidates or observed codes without staging or confirming a meaning. */
  async suggestConfirmedDecodes(sourceId: string, req: AkumaSuggestConfirmedDecodesRequest = {}): Promise<AkumaSuggestConfirmedDecodesResponse> {
    const path = confirmedDecodesPath(sourceId, "/suggest");
    if (!isObject(req) || (confirmedDecodeColumnFields.some((key) => req[key] !== undefined) &&
      missingStringField(req, confirmedDecodeColumnFields))) {
      throw new KaizenError("supply all three source identifiers", undefined, "INVALID_REQUEST");
    }
    const { sourceSchema, sourceTable, sourceColumn, guardrails } = req;
    const body: AkumaSuggestConfirmedDecodesRequest = sourceSchema === undefined
      ? {} : { sourceSchema, sourceTable, sourceColumn };
    if (guardrails !== undefined) {
      if (!isObject(guardrails)) {
        throw new KaizenError("guardrails must be an object", undefined, "INVALID_REQUEST");
      }
      const fields: (keyof Guardrails)[] = ["readOnly", "allowTables", "denyTables", "denyColumns", "maxRows", "timeoutSecs"];
      body.guardrails = Object.fromEntries(
        fields.filter((key) => hasMember(guardrails, key)).map((key) => [key, guardrails[key]]),
      );
    }
    const response = await this.http.post<unknown>(path, body);
    if (!validSuggestionResponse(response, body)) {
      throw new KaizenError("invalid confirmed decode suggestion response", undefined, "INVALID_RESPONSE");
    }
    return response;
  }

  /** Verify a lookup or inline decode of a source column (default-off). Branch on
   * `verdict`: only `DataCompatible` returns a `verificationId` to confirm. */
  async checkConfirmedDecode(sourceId: string, req: AkumaCheckConfirmedDecodeRequest): Promise<AkumaCheckConfirmedDecodeResponse> {
    const path = confirmedDecodesPath(sourceId, "/check");
    if (!isObject(req)) {
      throw new KaizenError("check request is required", undefined, "INVALID_REQUEST");
    }
    // Validate the members JSON.stringify sends. Response members stay strict.
    const request = Object.fromEntries(Object.entries(req).filter(([, value]) => value !== undefined));
    const problem = confirmedDecodeTargetProblem("request", request);
    const mixed = request.kind === "inline_dictionary"
      ? !validInlineDictionary(request.codeToMeaning)
      : request.codeToMeaning !== undefined;
    if (problem || mixed) {
      throw new KaizenError(problem ?? "invalid confirmed decode request", undefined, "INVALID_REQUEST");
    }
    return parseCheckConfirmedDecodeResponse(await this.http.post<unknown>(path, request));
  }

  /** Confirm a DataCompatible Check. idempotencyKey is required and sent as the
   * Idempotency-Key header: a new confirmation is HTTP 201; a same-key,
   * same-body retry replays it (HTTP 200, `replayed: true`). */
  async confirmConfirmedDecode(sourceId: string, req: AkumaConfirmConfirmedDecodeRequest): Promise<AkumaConfirmedDecodeMutationResponse> {
    const path = confirmedDecodesPath(sourceId, "/confirm");
    if (!req || typeof req.idempotencyKey !== "string" || req.idempotencyKey.trim().length === 0) {
      throw new KaizenError("idempotencyKey is required", undefined, "INVALID_REQUEST");
    }
    if (typeof req.verificationId !== "string" || req.verificationId.trim().length === 0) {
      throw new KaizenError("verificationId is required", undefined, "INVALID_REQUEST");
    }
    const response = await this.http.request<unknown>(
      "POST",
      path,
      { verificationId: req.verificationId, expectedActiveVersion: req.expectedActiveVersion },
      { "Idempotency-Key": req.idempotencyKey },
    );
    return parseConfirmedDecodeMutationResponse(response);
  }

  /** Revoke the active decode `decodeId` while it is still the expected version. */
  async revokeConfirmedDecode(
    sourceId: string,
    decodeId: string,
    req: AkumaRevokeConfirmedDecodeRequest,
  ): Promise<AkumaConfirmedDecodeMutationResponse> {
    if (typeof decodeId !== "string" || decodeId.trim().length === 0) {
      throw new KaizenError("decodeId is required", undefined, "INVALID_REQUEST");
    }
    const path = confirmedDecodesPath(sourceId, `/${encodeURIComponent(decodeId)}/revoke`);
    if (!isObject(req)) {
      throw new KaizenError("revoke request is required", undefined, "INVALID_REQUEST");
    }
    const response = await this.http.post<unknown>(path, { expectedActiveVersion: req.expectedActiveVersion });
    return parseConfirmedDecodeMutationResponse(response);
  }

  /** List a source's active decodes (with the owner's meanings) and drifted ones. */
  async listConfirmedDecodes(sourceId: string): Promise<AkumaListConfirmedDecodesResponse> {
    const response = await this.http.get<unknown>(confirmedDecodesPath(sourceId, ""));
    if (!isObject(response)) {
      throw confirmedDecodeResponseError(response, "list must be an object");
    }
    const problem = listConfirmedDecodesProblem(response);
    if (problem) throw confirmedDecodeResponseError(response, problem);
    return {
      ...(response as unknown as AkumaListConfirmedDecodesResponse),
      drifted: (response.drifted as unknown[]).map(normalizeConfirmedDecodeDrift),
    };
  }

  /** Explain a SQL query in plain English */
  async explain(sql: string): Promise<AkumaExplainResponse> {
    return this.http.post<AkumaExplainResponse>("/v1/akuma/explain", { sql });
  }

  /** Persist a manual schema source for Akuma query generation */
  async setSchema(schema: AkumaSchemaRequest): Promise<AkumaSchemaResponse> {
    return this.http.post<AkumaSchemaResponse>("/v1/akuma/schema", schema);
  }

  /** List persisted Akuma data sources */
  async listSources(): Promise<AkumaSourcesResponse> {
    return this.http.get<AkumaSourcesResponse>("/v1/akuma/sources");
  }

  /** Create a live Akuma data source */
  async createSource(req: AkumaCreateSourceRequest): Promise<AkumaSourceMutationResponse> {
    return this.http.post<AkumaSourceMutationResponse>("/v1/akuma/sources", req);
  }

  /** Create or reopen the owner's read-only Orders Sample source */
  async createSampleSource(): Promise<AkumaSourceMutationResponse> {
    return this.http.post<AkumaSourceMutationResponse>("/v1/akuma/sources/sample", {});
  }

  /** Delete a persisted Akuma data source */
  async deleteSource(id: string): Promise<AkumaSourceMutationResponse> {
    return this.http.request<AkumaSourceMutationResponse>("DELETE", `/v1/akuma/sources/${id}`);
  }

  /** Trigger an immediate live sync for a persisted Akuma data source */
  async syncSource(id: string): Promise<AkumaSourceMutationResponse> {
    return this.http.post<AkumaSourceMutationResponse>(`/v1/akuma/sources/${id}/sync`, {});
  }
}
