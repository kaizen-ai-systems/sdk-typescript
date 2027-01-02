import { KaizenError, KaizenResultTruncatedError } from "../core/errors";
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
  AkumaVerifyTenantSqlRequest,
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
  AkumaStreamExecutor,
  AkumaStreamResult,
  AkumaStreamVerifiedOptions,
  AkumaMySqlConnectionLike,
  AkumaMySqlPoolLike,
  AkumaPgClientLike,
  AkumaRowBound,
  AkumaTenantScopeReceipt,
  AkumaTruncation,
  AkumaVerifiedExecutor,
  AkumaVerifiedTxRunner,
  AkumaVerifiedResult,
  AkumaInteractiveQueryResponse,
  AkumaTenantPolicyInput,
  AkumaTenantPolicyValidation,
  AkumaTenantPolicyWarning,
  AkumaTableResolution,
  AkumaTableScope,
  AkumaSourceTenantPolicy,
  AkumaTenantPolicyVersion,
  AkumaTenantPolicyVersionList,
  AkumaPolicyDiff,
  AkumaPolicyDiffSide,
  AkumaPolicyReview,
  AkumaRestoreTenantPolicyRequest,
  AkumaRestoredTenantPolicy,
  AkumaTenantPolicyDraft,
  AkumaTenantPolicyDraftInput,
  AkumaTenantPolicyDraftPolicy,
  AkumaActivateTenantPolicyDraftRequest,
  AkumaActivatedTenantPolicy,
  AkumaReportingContract,
  AkumaReportingContractValidation,
  AkumaSourceReportingContract,
  AkumaTenantTokenRequest,
  AkumaTenantTokenResponse,
  AkumaListUnansweredQuestionsRequest,
  AkumaUnansweredQuestionsResponse,
  AkumaListSuggestionsRequest,
  AkumaSuggestionsResponse,
  AkumaSchemaInventory,
  AkumaProvenance,
  AkumaProvenanceFilter,
  AkumaProvenanceJoin,
  AkumaProvenanceProjection,
  AkumaProvenanceWarning,
  AkumaPolicyReplayBundle,
  AkumaPolicyReplayEngine,
  AkumaPolicyReplayReport,
  AkumaPolicyReplayRequest,
  AkumaSavedPolicyTestCase,
  AkumaSavedPolicyTestCaseInput,
  AkumaQueryRequest,
  AkumaQueryResponse,
  AkumaSchemaRequest,
  AkumaSchemaResponse,
  AkumaSourceMutationResponse,
  AkumaSourcesResponse,
  Guardrails,
} from "../types/akuma";
import { knownAggregates, validReceipt, validScopeSummary } from "./akuma-receipt";
import { parseReplayEngine, parseReplayReport, parseSavedCase, parseSavedCases, replayBundle, replayRequest, savedCase } from "./akuma-replay";
import {
  RowStream, checkColumns, isPgPool, mySqlCore, setTimezone, startCleanup, streamMySqlRows, streamPostgres, truncationOf,
} from "./akuma-stream";
import { isStatelessToken, validStatelessForm } from "./akuma-turns";

/** The `code` of an abstained reply when the source's keys do not show that a join
 * leaves each row of a total once. Present no answer. `code` is an open set: treat a
 * value that you do not know in the same way. */
export const AKUMA_CODE_JOIN_FANOUT_UNPROVEN = "join_fanout_unproven";

function interactiveResponseErrorData(response: unknown): Record<string, unknown> {
  if (response !== null && typeof response === "object" && !Array.isArray(response)) {
    return response as Record<string, unknown>;
  }
  return { response };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A record as an object literal or JSON gives it. JSON.stringify would write a
 * Map, a Set or another instance without its content. */
function isPlainRecord(value: unknown): boolean {
  if (!isObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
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

/** An id that can only be one segment of a path. */
function pathSegment(id: string, name: string): string {
  if (!nonEmptyString(id) || id === "." || id === ".." || /[/?#\s]/u.test(id)) {
    throw new KaizenError(`invalid ${name}`, undefined, "INVALID_REQUEST");
  }
  return encodeURIComponent(id);
}

export function tenantPath(sourceId: string, resource: string): string {
  return `/v1/akuma/sources/${pathSegment(sourceId, "sourceId")}/${resource}`;
}

function testCasePath(sourceId: string, caseId: string): string {
  return tenantPath(sourceId, `policy-test-cases/${pathSegment(caseId, "caseId")}`);
}

function validTenantNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && Array.from(value).every(nonEmptyString) &&
    new Set(value).size === value.length;
}

/** Each scope has exactly one of its two members. A null one is there, too. */
function validTableScopes(value: unknown): value is Record<string, AkumaTableScope> {
  return isObject(value) && Object.keys(value).length <= 100 && Object.entries(value).every(([table, scope]) =>
    nonEmptyString(table) && isObject(scope) && (scope.via === undefined
      ? nonEmptyString(scope.tenantColumn)
      : scope.tenantColumn === undefined && isObject(scope.via) && !missingStringField(scope.via, ["column", "parent", "parentKey"])));
}

function validPolicyWarnings(value: unknown): value is AkumaTenantPolicyWarning[] {
  return Array.isArray(value) && Array.from(value).every((warning) =>
    isObject(warning) && nonEmptyString(warning.code) && !optionalStringsProblem("warning", warning, ["table", "problem"]));
}

function validTableResolution(value: unknown): value is AkumaTableResolution {
  return isObject(value) && nonEmptyString(value.table) && nonEmptyString(value.kind) && integerAtLeast(value.depth, 0) &&
    isStrings(value.evidence) && !optionalStringsProblem("resolution", value, ["column", "parent", "parentKey"]);
}

function validTenantPolicy(value: unknown): value is AkumaTenantPolicyInput {
  if (!isObject(value)) return false;
  const { allowedTables = [], sharedReferenceTables = [], sharedReferenceSchemas = [], tableScopes = {} } = value;
  if (!validTenantNames(allowedTables) || !validTenantNames(sharedReferenceTables) ||
      !validTenantNames(sharedReferenceSchemas) || !validTableScopes(tableScopes)) return false;
  if (value.mode === "column_scope") {
    return nonEmptyString(value.tenantColumn) &&
      (value.tenantValueType === "text" || value.tenantValueType === "uuid" || value.tenantValueType === "int64") &&
      (absent(value.rlsSessionSetting) || nonEmptyString(value.rlsSessionSetting)) &&
      absent(value.tenantSchemaPrefix) && sharedReferenceSchemas.length === 0;
  }
  return value.mode === "schema_per_tenant" &&
    absent(value.tenantColumn) && absent(value.tenantValueType) && absent(value.rlsSessionSetting) &&
    allowedTables.length === 0 && sharedReferenceTables.length === 0 && Object.keys(tableScopes).length === 0 &&
    (absent(value.tenantSchemaPrefix) || nonEmptyString(value.tenantSchemaPrefix));
}

/** The writable fields of a policy that the API returned. */
function validReturnedPolicy(value: unknown): value is AkumaTenantPolicyInput {
  return isObject(value) && validTenantPolicy(value) &&
    ["tenantColumn", "tenantValueType", "rlsSessionSetting", "tenantSchemaPrefix"].every(
      (key) => hasMember(value, key) && (value as Record<string, unknown>)[key] !== undefined,
    ) && !!value.allowedTables && !!value.sharedReferenceTables && !!value.sharedReferenceSchemas;
}

function writableTableScope({ tenantColumn, via }: AkumaTableScope): AkumaTableScope {
  return via === undefined
    ? { tenantColumn: tenantColumn as string }
    : { via: { column: via.column, parent: via.parent, parentKey: via.parentKey } };
}

/** Only the writable fields, even when the caller passes a previously read policy,
 * which can have members that this version does not know. An undefined
 * `tableScopes` is left out of the request, and `{}` is sent. */
/** Only the members of a policy, so that what was read can be sent back. */
function policyFields<T extends AkumaTenantPolicyInput | AkumaTenantPolicyDraftPolicy>(policy: T): T {
  const { mode, tenantColumn, tenantValueType, rlsSessionSetting, allowedTables,
    sharedReferenceTables, tenantSchemaPrefix, sharedReferenceSchemas, tableScopes } = policy;
  return { mode, tenantColumn, tenantValueType, rlsSessionSetting, allowedTables,
    sharedReferenceTables, tenantSchemaPrefix, sharedReferenceSchemas,
    tableScopes: tableScopes && Object.fromEntries(
      Object.entries(tableScopes).map(([table, scope]) => [table, writableTableScope(scope)])) } as T;
}

function writablePolicy(policy: AkumaTenantPolicyInput): AkumaTenantPolicyInput {
  if (!validTenantPolicy(policy) || (policy.tableScopes !== undefined && !isPlainRecord(policy.tableScopes))) {
    throw new KaizenError("invalid tenant policy", undefined, "INVALID_REQUEST");
  }
  return policyFields(policy);
}

function parseTenantPolicy(value: unknown): AkumaSourceTenantPolicy {
  if (!isObject(value) || !validReturnedPolicy(value) || !integerAtLeast(value.policyRevision, 1) ||
      missingStringField(value, ["sourceId", "createdAt", "updatedAt"]) ||
      (value.warnings !== undefined && !validPolicyWarnings(value.warnings))) {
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

function validSuggestionDays(value: unknown): value is number {
  return integerAtLeast(value, 1) && value <= 30;
}

function validSuggestions(value: unknown, days: number | undefined): value is AkumaSuggestionsResponse {
  return isObject(value) && nonEmptyString(value.sourceId) && nonEmptyString(value.since) &&
    validSuggestionDays(value.days) && (days === undefined || value.days === days) &&
    typeof value.subjectsSuppressed === "boolean" && typeof value.truncated === "boolean" &&
    Array.isArray(value.signals) && !(value.subjectsSuppressed && value.signals.length > 0) &&
    value.signals.every((signal) => isObject(signal) && integerAtLeast(signal.events, 1) &&
      ["reason", "schema", "table", "lastSeenDay", "action"].every((name) => nonEmptyString(signal[name])) &&
      typeof signal.column === "string" && typeof signal.detail === "string") &&
    Array.isArray(value.reasonTotals) &&
    value.reasonTotals.every((total) => isObject(total) && nonEmptyString(total.reason) && integerAtLeast(total.events, 1));
}

function validSchemaInventory(value: unknown): value is AkumaSchemaInventory {
  return isObject(value) && nonEmptyString(value.sourceId) && nonEmptyString(value.dialect) &&
    integerAtLeast(value.schemaRevision, 0) && Array.isArray(value.tables) &&
    value.tables.every((table) => isObject(table) && nonEmptyString(table.name) &&
      (table.servedAs === undefined || nonEmptyString(table.servedAs)) &&
      Array.isArray(table.columns) && table.columns.every(nonEmptyString));
}

/** What each checker says: the SQL's database, whether the server ran it in a
 * transaction, whether it needs the reply's time zone, and whether its limit asks
 * for one row past the cap. */
interface TenantScopeChecker { mysql: boolean; dbTxn: boolean; sessionTz: boolean; rowProbe: boolean }

// Every checker value, looked up whole and never split. This is the only place
// that compares one.
const TENANT_SCOPE_CHECKERS: Record<AkumaTenantScopeReceipt["checker"], TenantScopeChecker> = {
  "sql_parser_pg": { mysql: false, dbTxn: false, sessionTz: false, rowProbe: false },
  "sql_parser_pg+db_txn": { mysql: false, dbTxn: true, sessionTz: false, rowProbe: false },
  "sql_parser_pg+session_tz": { mysql: false, dbTxn: false, sessionTz: true, rowProbe: false },
  "sql_parser_pg+db_txn+session_tz": { mysql: false, dbTxn: true, sessionTz: true, rowProbe: false },
  "sql_parser_pg+row_probe": { mysql: false, dbTxn: false, sessionTz: false, rowProbe: true },
  "sql_parser_pg+db_txn+row_probe": { mysql: false, dbTxn: true, sessionTz: false, rowProbe: true },
  "sql_parser_pg+session_tz+row_probe": { mysql: false, dbTxn: false, sessionTz: true, rowProbe: true },
  "sql_parser_pg+db_txn+session_tz+row_probe": { mysql: false, dbTxn: true, sessionTz: true, rowProbe: true },
  "sql_parser_mysql": { mysql: true, dbTxn: false, sessionTz: false, rowProbe: false },
  "sql_parser_mysql+row_probe": { mysql: true, dbTxn: false, sessionTz: false, rowProbe: true },
};

function tenantScopeChecker(value: unknown): TenantScopeChecker | undefined {
  return typeof value === "string" && hasMember(TENANT_SCOPE_CHECKERS as unknown as Record<string, unknown>, value)
    ? TENANT_SCOPE_CHECKERS[value as AkumaTenantScopeReceipt["checker"]] : undefined;
}

/** Whether a checker is the plain one of its database: no server transaction, no
 * time zone and no row probe. */
export function isPlainChecker(value: unknown, mysql: boolean): boolean {
  const checker = tenantScopeChecker(value);
  return checker?.mysql === mysql && !checker.dbTxn && !checker.sessionTz && !checker.rowProbe;
}

/** The parsed checker of a valid receipt. The mode alone decides rlsArmed. An armed
 * setting needs a transaction, but the server also runs SQL in one without arming
 * a setting. */
function validTenantScope(value: unknown): TenantScopeChecker | undefined {
  if (!isObject(value)) return undefined;
  const checker = tenantScopeChecker(value.checker);
  return checker && value.verified === true &&
    (value.mode === "column_ast" || value.mode === "column_ast_and_rls" || value.mode === "schema_per_tenant") &&
    value.rlsArmed === (value.mode === "column_ast_and_rls") &&
    (!value.rlsArmed || checker.dbTxn) &&
    integerAtLeast(value.scopedTables, 0) && integerAtLeast(value.sharedReferenceTables, 0) ? checker : undefined;
}

// The largest cap a request gets without declaring the row probe, and the most
// rows the buffered runners hold in memory.
export const DEFAULT_ROW_CAP = 1000;

/** Whether a reply's row bound is one the server issues with its checker. Only a
 * reply without a probe may omit it. */
function validRowBound(value: unknown, checker: TenantScopeChecker): boolean {
  if (value === undefined) return !checker.rowProbe;
  return isObject(value) && integerAtLeast(value.cap, 1) && integerAtLeast(value.sqlLimit, 1) &&
    (value.source === "injected" || value.source === "query" || value.source === "saved") &&
    typeof value.probeRequested === "boolean" && value.probe === checker.rowProbe &&
    (value.offset === undefined || integerAtLeast(value.offset, 0)) &&
    (value.rebound === undefined || typeof value.rebound === "boolean") &&
    (!value.rebound || value.source === "injected") &&
    (value.cap <= DEFAULT_ROW_CAP || value.probeRequested) &&
    (value.probe ? value.probeRequested && value.sqlLimit === value.cap + 1 : value.sqlLimit <= value.cap);
}

/** The rows a runner may return and what is known about the rest. The cap is
 * counted here and never written into the SQL. The rows are a copy, because the
 * client can keep the driver's array and change it after the count. */
function boundRows<TRow>(bound: AkumaRowBound | undefined, fetched: TRow[]): AkumaVerifiedResult<TRow> {
  const result = (truncation: AkumaTruncation): AkumaVerifiedResult<TRow> => {
    const rows = fetched.slice(0, bound?.cap);
    return {
      rows, rowCount: rows.length, rowCap: bound?.cap ?? null, truncation,
      truncated: truncation === "exact" || truncation === "possible",
    };
  };
  if (!bound) return result("unknown");
  if (fetched.length > bound.sqlLimit) {
    throw new KaizenError("The database returned more rows than the verified SQL allows", undefined, "INVALID_RESPONSE");
  }
  return result(truncationOf(bound, fetched.length));
}

/** Runs a callback executor, which supplies the connection and passes on the rows
 * that run gives it, in the same array or an unchanged copy. run settles only
 * after its transaction has ended, so rows count only when they come from a run
 * that ended cleanly. A callback that catches a failure, or returns other rows,
 * gets no result. The callback never holds an array that the caller receives. */
async function runCallback<TRow>(
  callback: AkumaVerifiedTxRunner<TRow>,
  run: (client: AkumaPgClientLike | AkumaMySqlConnectionLike) => Promise<AkumaVerifiedResult<TRow>>,
): Promise<AkumaVerifiedResult<TRow>> {
  const finished: AkumaVerifiedResult<TRow>[] = [];
  let failure: { error: unknown } | undefined;
  const returned: unknown = await callback(async (client) => {
    try {
      const result = await run(client);
      finished.push(result);
      return result.rows.slice();
    } catch (error) {
      failure = { error };
      throw error;
    }
  });
  const result = finished.find(({ rows }) => Array.isArray(returned) && returned.length === rows.length &&
    rows.every((row, i) => Object.is(returned[i], row)));
  if (result) return { ...result, rows: result.rows.slice() };
  // The callback caught this error. Without it, nobody would learn the cause.
  if (failure && finished.length === 0) throw failure.error;
  throw new KaizenError("The executor callback must return the rows that the runner gave it", undefined, "INVALID_RESPONSE");
}

const contractHash = /^[0-9a-f]{64}$/;
const timezoneName = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/;

/** The server's limit is 64 characters too. */
function validTimezone(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && timezoneName.test(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && Array.from(value).every((item) => typeof item === "string");
}

/** Checks the reporting receipt and column metadata of a reply, if any, when it
 * is parsed and again before executeVerified. Unknown members are ignored. */
function validReporting(reply: AkumaInteractiveQueryResponse): boolean {
  const { reporting, columnMetadata: entries } = reply as { reporting?: unknown; columnMetadata?: unknown };
  const checker = validTenantScope(reply.tenantScope);
  if (reporting === undefined) return entries === undefined && !checker?.sessionTz;
  if (reply.status !== "completed" || reply.code || !checker || !isObject(reporting)) return false;
  const { rules } = reporting;
  if (reporting.verified !== true ||
      reporting.checker !== (checker.mysql ? "reporting_ast_mysql" : "reporting_ast_pg") ||
      !isObject(rules) || !isStrings(rules.measures) ||
      !["requiredFilters", "enumColumns", "unitColumns"].every((key) => integerAtLeast(rules[key], 0))) return false;
  // A receipt names a contract, a time zone or both.
  if (checker.sessionTz ? !validTimezone(reporting.timezone) : reporting.timezone !== undefined) return false;
  if (reporting.contractHash === undefined && reporting.contractRevision === undefined) {
    return checker.sessionTz && entries === undefined;
  }
  if (typeof reporting.contractHash !== "string" || !contractHash.test(reporting.contractHash) ||
      !integerAtLeast(reporting.contractRevision, 1)) return false;
  if (entries === undefined) return true;
  if (!Array.isArray(entries) || !Array.from(entries).every(validColumnMetadata) ||
      new Set(entries.map(({ index }) => index)).size !== entries.length) return false;
  // The currency is read from exactly one other column.
  return entries.every((entry) => entry.unit?.currencyOutput === undefined ||
    entries.filter((other) => other !== entry && other.name === entry.unit.currencyOutput).length === 1);
}

function validColumnMetadata(value: unknown): boolean {
  if (!isObject(value) || !integerAtLeast(value.index, 0) || typeof value.name !== "string" ||
      optionalStringsProblem("columnMetadata", value, ["table", "column", "aggregate", "measure"])) return false;
  const { enum: codes, unit } = value;
  if (codes !== undefined && !(isObject(codes) && (codes.type === "integer" || codes.type === "string") &&
      isObject(codes.values) && isStrings(Object.values(codes.values)))) return false;
  return unit === undefined || (isObject(unit) && unit.unit === "minor" && integerAtLeast(unit.scale, 0) && unit.scale <= 6 &&
    !optionalStringsProblem("unit", unit, ["currencyColumn", "currency", "currencyOutput"]));
}

/** What a stored contract and a validated one have in common. */
function validContractResult(value: Record<string, unknown>): boolean {
  return isDigest(value.contractHash) &&
    isObject(value.contract) && value.contract.version === 1 && isObject(value.contract.tables) &&
    validContractWarnings(value.warnings);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && contractHash.test(value);
}

function validContractWarnings(value: unknown): boolean {
  return Array.isArray(value) && value.every((w) => isObject(w) && typeof w.path === "string" && typeof w.code === "string");
}

/** A revision to send. A larger integer would be another number on the wire. */
function isRevision(value: unknown, min: number): value is number {
  return integerAtLeast(value, min) && Number.isSafeInteger(value);
}

function validPolicyVersion(value: unknown): value is AkumaTenantPolicyVersion {
  if (!isObject(value) || !isObject(value.reportingContract)) return false;
  const contract = value.reportingContract;
  return integerAtLeast(value.policyRevision, 1) && !missingStringField(value, ["event", "provenance", "recordedAt"]) &&
    typeof value.live === "boolean" &&
    (value.restoredFromRevision === null || integerAtLeast(value.restoredFromRevision, 1)) &&
    (value.event === "deleted" ? value.policyDigest === null : isDigest(value.policyDigest)) &&
    nonEmptyString(contract.state) && (contract.revision === null || integerAtLeast(contract.revision, 1)) &&
    (contract.hash === null || isDigest(contract.hash)) &&
    (value.policy === undefined || validReturnedPolicy(value.policy));
}

function versionPath(sourceId: string, revision: number, suffix = ""): string {
  const path = tenantPath(sourceId, "tenant-policy/versions/");
  if (!isRevision(revision, 1)) {
    throw new KaizenError("invalid tenant policy revision", undefined, "INVALID_REQUEST");
  }
  return `${path}${revision}${suffix}`;
}

function validPolicyChange(value: unknown): boolean {
  return isObject(value) && typeof value.path === "string" &&
    (value.op === "add" || value.op === "remove" || value.op === "replace") &&
    hasMember(value, "from") === (value.op !== "add") && hasMember(value, "to") === (value.op !== "remove");
}

/** The members that a restore and an activation have in common. */
function reviewedWrite(value: { expectedPolicyRevision: number; expectedContractRevision: number; reviewed?: AkumaPolicyReview }) {
  if (!isObject(value) || !isRevision(value.expectedPolicyRevision, 0) || !isRevision(value.expectedContractRevision, 0)) return undefined;
  const { expectedPolicyRevision, expectedContractRevision, reviewed } = value as typeof value & { reviewed?: AkumaPolicyReview };
  if (reviewed === undefined) return { expectedPolicyRevision, expectedContractRevision };
  if (!isObject(reviewed) || !isDigest(reviewed.policyDigest) || !isDigest(reviewed.schemaDigest) ||
      (reviewed.contractHash !== null && !isDigest(reviewed.contractHash))) return undefined;
  const { policyDigest, contractHash: hash, schemaDigest } = reviewed as AkumaPolicyReview;
  return { expectedPolicyRevision, expectedContractRevision, reviewed: { policyDigest, contractHash: hash, schemaDigest } };
}

function validContractIdentity(value: unknown): boolean {
  return value === null || (isObject(value) && integerAtLeast(value.revision, 1) && isDigest(value.hash));
}

function validPolicyProblem(value: unknown): boolean {
  return isObject(value) && typeof value.path === "string" && nonEmptyString(value.code) && !optionalStringsProblem("problem", value, ["detail"]);
}

/** A policy that can break the rules. The answer has every member but `tableScopes`. */
function validDraftPolicy(value: unknown): boolean {
  return isObject(value) && typeof value.mode === "string" &&
    ["tenantColumn", "tenantValueType", "rlsSessionSetting", "tenantSchemaPrefix"].every(
      (key) => value[key] === null || typeof value[key] === "string") &&
    [value.allowedTables, value.sharedReferenceTables, value.sharedReferenceSchemas].every(isStrings) &&
    (value.tableScopes === undefined || validTableScopes(value.tableScopes));
}

function parsePolicyDraft(value: unknown): AkumaTenantPolicyDraft {
  const contract = isObject(value) && isObject(value.reportingContract) ? value.reportingContract : {};
  if (!isObject(value) || missingStringField(value, ["draftId", "updatedAt"]) || !integerAtLeast(value.draftVersion, 1) ||
      !isDigest(value.draftDigest) || typeof value.valid !== "boolean" || !validDraftPolicy(value.policy) ||
      ![value.basePolicyRevision, value.baseContractRevision].every((revision) => revision === null || integerAtLeast(revision, 1)) ||
      !(contract.disposition === "replace"
        ? validContractResult(contract)
        : (contract.disposition === "keep" || contract.disposition === "remove") && validContractWarnings(contract.warnings) &&
          contract.contract === undefined && contract.contractHash === undefined) ||
      !Array.isArray(value.problems) || !value.problems.every(validPolicyProblem) || !validPolicyWarnings(value.warnings)) {
    throw new KaizenError("invalid tenant policy draft response", undefined, "INVALID_RESPONSE");
  }
  return value as unknown as AkumaTenantPolicyDraft;
}

function writableDraft(draft: AkumaTenantPolicyDraftInput): AkumaTenantPolicyDraftInput {
  const invalid = new KaizenError("invalid tenant policy draft", undefined, "INVALID_REQUEST");
  if (!isObject(draft) || !isObject(draft.policy)) throw invalid;
  const { policy, reportingContract, expectedDraftId, expectedDraftVersion } = draft as AkumaTenantPolicyDraftInput;
  if (typeof policy.mode !== "string" ||
      (policy.tableScopes !== undefined && (!validTableScopes(policy.tableScopes) || !isPlainRecord(policy.tableScopes))) ||
      (expectedDraftId !== undefined && !nonEmptyString(expectedDraftId)) ||
      (expectedDraftVersion !== undefined && !isRevision(expectedDraftVersion, 0))) throw invalid;
  const body: AkumaTenantPolicyDraftInput = { policy: policyFields(policy), expectedDraftId, expectedDraftVersion };
  if (reportingContract !== undefined) {
    if (!isObject(reportingContract)) throw invalid;
    const { disposition, contract } = reportingContract as { disposition: string; contract?: AkumaReportingContract };
    if (disposition === "replace" && isObject(contract)) {
      body.reportingContract = { disposition, contract };
    } else if ((disposition === "keep" || disposition === "remove") && contract === undefined) {
      body.reportingContract = { disposition };
    } else {
      throw invalid;
    }
  }
  return body;
}

function parseReportingContract(value: unknown): AkumaSourceReportingContract {
  if (!isObject(value) || !validContractResult(value) || !integerAtLeast(value.contractRevision, 1) || value.formatVersion !== 1 ||
      (value.dialect !== "postgres" && value.dialect !== "mysql") ||
      missingStringField(value, ["sourceId", "createdAt", "updatedAt"]) ||
      (hasMember(value, "unchanged") && typeof value.unchanged !== "boolean")) {
    throw new KaizenError("invalid reporting contract response", undefined, "INVALID_RESPONSE");
  }
  return value as unknown as AkumaSourceReportingContract;
}

/** Closes the connection behind a client that the caller passed. */
async function closeClient(client: AkumaPgClientLike, reason: Error | boolean): Promise<void> {
  try {
    if (client.release) client.release(reason);
    else await startCleanup()(Promise.resolve(client.end?.()));
  } catch {
    // The query error explains the failure. Keep it.
  }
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
export function singleStatement(text: string): string {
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

const mySqlInvalid = (message: string) => new KaizenError(message, undefined, "INVALID_REQUEST");

function checkMySqlConfig(config: MySqlConfig | undefined): void {
  if (config?.multipleStatements || (Number(config?.clientFlags) & MYSQL_MULTI_STATEMENTS) !== 0) {
    throw mySqlInvalid("Refusing a MySQL connection with multipleStatements enabled");
  }
  // mysql2 sends the text this function returns, not the SQL it is given.
  if (typeof config?.queryFormat === "function") {
    throw mySqlInvalid("Refusing a MySQL connection with a custom queryFormat");
  }
}

type MySqlQuery = (text: string) => Promise<{ rows: Record<string, unknown>[]; fields: { name: string }[] }>;

/** A connection's part in a run. destroy closes it for good and remembers that. */
interface MySqlRun<T> {
  sql: string;
  timeoutMs: number;
  method: string;
  /** Runs the SQL. After a failure that leaves unread rows it calls destroy. */
  read(query: MySqlQuery): Promise<T>;
  destroy(): void;
  destroyed(): boolean;
  /** How the statements up to the cleanup wait for the database. */
  wait?<V>(work: Promise<V>): Promise<V>;
  /** Called when the cleanup starts. All of its statements wait through the result. */
  startCleanup(): <V>(work: Promise<V>) => Promise<V>;
}

// Invariants:
//  1. SET TRANSACTION fails with 1568 inside a transaction, before anything
//     could commit or roll back the caller's work.
//  2. The SQL runs unchanged between START TRANSACTION READ ONLY and ROLLBACK.
//  3. The connection leaves with its own timeout restored, or destroyed.
//  4. No result leaves before ROLLBACK and the timeout's restore succeed.
async function runMySql<T>(client: AkumaPgClientLike | AkumaMySqlConnectionLike, run: MySqlRun<T>): Promise<T> {
  const { sql, timeoutMs, destroy, wait = work => work } = run;
  const conn = client as AkumaMySqlConnectionLike & {
    promise?: unknown; config?: MySqlConfig; connection?: { config?: MySqlConfig };
  };
  // mysql2's callback API has promise(), which returns the usable object.
  if (typeof conn?.query !== "function" || typeof conn.destroy !== "function" || typeof conn.promise === "function") {
    throw mySqlInvalid("Expected a mysql2/promise connection");
  }
  checkMySqlConfig(conn.config ?? conn.connection?.config);
  const queryWith = (settle: <V>(work: Promise<V>) => Promise<V>): MySqlQuery => async (text) => {
    // Connection defaults can reshape rows and round large BIGINT values.
    const reply: unknown = await settle(conn.query({
      sql: text, values: [], rowsAsArray: false, nestTables: false, supportBigNumbers: true,
    }));
    if (!Array.isArray(reply)) throw mySqlInvalid("Expected a mysql2/promise connection");
    return { rows: reply[0], fields: reply[1] };
  };
  const query = queryWith(wait);
  const read = async (text: string): Promise<string[]> =>
    Object.values((await query(text)).rows?.[0] ?? {}).map(String);

  // Alone, because PostgreSQL also answers it.
  const [version = ""] = await read("SELECT VERSION()");
  const mariadb = /mariadb/i.test(version);
  const [, major, minor] = (/^(?:5\.5\.5-)?(\d+)\.(\d+)/.exec(version) ?? []).map(Number);
  if (!(mariadb ? major > 10 || (major === 10 && minor >= 6) : major >= 8)) {
    throw mySqlInvalid("This reply requires MySQL 8.0 or MariaDB 10.6 or later");
  }
  const variable = mariadb ? "max_statement_time" : "max_execution_time";
  const [sqlMode = "", clientCharset = "", connectionCharset = "", saved = ""] = await read(
    `SELECT @@session.sql_mode, @@character_set_client, @@character_set_connection, @@session.${variable}`);
  const [mode] = MYSQL_FORBIDDEN_MODE.exec(sqlMode) ?? [];
  if (mode) throw mySqlInvalid(`Refusing a MySQL connection in sql_mode ${mode.toUpperCase()}`);
  if (/[^\x00-\x7f]/.test(sql) && ![clientCharset, connectionCharset].every(name => /^utf8/i.test(name))) {
    throw mySqlInvalid("Non-ASCII SQL requires a utf8mb4 MySQL connection");
  }
  // MariaDB counts seconds to the microsecond, MySQL whole milliseconds.
  if (!(mariadb ? /^\d{1,8}(\.\d{1,6})?$/ : /^\d{1,10}$/).test(saved)) {
    throw mySqlInvalid(`Cannot read ${variable} from the MySQL connection`);
  }
  const requested = mariadb ? timeoutMs / 1000 : timeoutMs;
  const limit = Number(saved) > 0 && Number(saved) < requested ? saved : mariadb ? requested.toFixed(3) : timeoutMs;

  try {
    await query("SET TRANSACTION READ ONLY");
  } catch (error) {
    if ((error as { errno?: unknown } | null)?.errno === 1568) {
      throw mySqlInvalid(`Connection must be idle before ${run.method}`);
    }
    destroy();
    throw error;
  }
  let outcome: { result: T } | { error: unknown };
  try {
    await query("START TRANSACTION READ ONLY");
    await query(`SET SESSION ${variable} = ${limit}`);
    outcome = { result: await run.read(query) };
  } catch (error) {
    if (run.destroyed()) throw error;
    outcome = { error };
  }
  const last = queryWith(run.startCleanup());
  try {
    await last("ROLLBACK");
    await last(`SET SESSION ${variable} = ${saved}`);
  } catch (rollbackError) {
    destroy();
    if ("result" in outcome) throw rollbackError;
    if (typeof outcome.error === "object" && outcome.error !== null) {
      Reflect.defineProperty(outcome.error, "rollbackError", { value: rollbackError, configurable: true });
    }
  }
  if ("result" in outcome) return outcome.result;
  throw outcome.error;
}

/** The pool behind an executor, or undefined for a connection. */
function mySqlPool(executor: unknown): AkumaMySqlPoolLike | undefined {
  const pool = (executor ?? {}) as Partial<AkumaMySqlPoolLike> & {
    promise?: unknown; pool?: { config?: { connectionConfig?: MySqlConfig } };
  };
  if (typeof pool.getConnection !== "function") return undefined;
  // Without its callback, the callback API's getConnection() throws later, outside this call.
  if (typeof pool.promise === "function") throw mySqlInvalid("Expected a mysql2/promise pool");
  checkMySqlConfig(pool.pool?.config?.connectionConfig);
  return executor as AkumaMySqlPoolLike;
}

/** Calls work with a pool's connection, or with the caller's own, and gives a
 * pooled one back unless it was destroyed. */
async function withMySqlConnection<T>(
  executor: unknown, destroyed: () => boolean, work: (conn: AkumaMySqlConnectionLike) => Promise<T>,
  acquire: (pool: AkumaMySqlPoolLike) => Promise<AkumaMySqlConnectionLike> = pool => pool.getConnection(),
): Promise<T> {
  const pool = mySqlPool(executor);
  if (!pool) return work(executor as AkumaMySqlConnectionLike);
  const conn = await acquire(pool);
  let result: T;
  try {
    result = await work(conn);
  } catch (error) {
    try {
      if (!destroyed()) conn.release?.();
    } catch {
      // The query error explains the failure. Keep it.
    }
    throw error;
  }
  conn.release?.();
  return result;
}

/** Runs checked SQL and returns what accept makes of its rows. accept checks the
 * row count before any row leaves this function. */
async function executeVerifiedMySql<TRow>(
  sql: string, timeoutMs: number, executor: AkumaVerifiedExecutor<TRow>,
  accept: (rows: TRow[]) => AkumaVerifiedResult<TRow>,
): Promise<AkumaVerifiedResult<TRow>> {
  let destroyed = false;
  const run = (conn: AkumaPgClientLike | AkumaMySqlConnectionLike) => runMySql(conn, {
    sql, timeoutMs, method: "executeVerified",
    read: async (query) => {
      const { rows, fields } = await query(sql);
      if (!Array.isArray(rows)) throw new KaizenError("Query returned no result set", undefined, "INVALID_RESPONSE");
      checkColumns(fields);
      return accept(rows as TRow[]);
    },
    destroy: () => {
      destroyed = true;
      try {
        (conn as AkumaMySqlConnectionLike).destroy();
      } catch {
        // The connection is already unusable.
      }
    },
    destroyed: () => destroyed,
    startCleanup,
  });
  if (typeof executor === "function") return runCallback(executor, run);
  return withMySqlConnection(executor, () => destroyed, run);
}

/** Streams checked SQL on a mysql2/promise pool or connection. */
async function streamMySql<TRow>(run: RowStream<TRow>, sql: string, timeoutMs: number, executor: unknown): Promise<void> {
  let destroyed = false;
  await withMySqlConnection(executor, () => destroyed, async (conn) => {
    const core = mySqlCore(conn);
    if (!core) throw mySqlInvalid("This MySQL driver cannot stream. Export needs mysql2 with row streaming.");
    run.check();
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      try {
        conn.destroy();
      } catch {
        // The connection is already unusable.
      }
      core.stream.destroy(); // destroy() above can wait for the server to close the socket
    };
    try {
      await runMySql(conn, {
        sql, timeoutMs, method: "executeVerifiedStream",
        read: () => streamMySqlRows(run, core, sql, destroy),
        // A run that ended early can leave a statement open, so nothing may follow it.
        destroy, destroyed: () => destroyed || run.spoiled, wait: work => run.wait(work), startCleanup,
      });
    } catch (error) {
      if (run.spoiled) destroy();
      throw error;
    }
  }, (pool) => {
    const connecting = pool.getConnection();
    return run.wait(connecting).catch((error: unknown) => {
      connecting.then(late => late.release?.(), () => undefined);
      throw error;
    });
  });
  run.check(); // it can have ended during the cleanup, which has its own limit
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
      (payload.status === "completed" &&
        (payload.code === "tenant_scope_unproven" || payload.code === "row_bound_unproven" ||
          payload.code === "reporting_contract_unproven" || payload.code === AKUMA_CODE_JOIN_FANOUT_UNPROVEN))) {
    throw new KaizenError("invalid interactive response code", undefined, "INVALID_RESPONSE", undefined, payloadData);
  }
  if (hasMember(payloadData, "tenantScope") &&
      (payload.status !== "completed" || payload.code || !validTenantScope(payload.tenantScope))) {
    throw new KaizenError("invalid interactive tenantScope", undefined, "INVALID_RESPONSE", undefined, payloadData);
  }
  if (!validReporting(payload)) {
    throw new KaizenError("invalid interactive reporting or columnMetadata", undefined, "INVALID_RESPONSE", undefined, payloadData);
  }
  const checker = validTenantScope(payload.tenantScope);
  if (hasMember(payloadData, "rowBound") && (!checker || payload.rowBound === undefined) ||
      checker && !validRowBound(payload.rowBound, checker)) {
    throw new KaizenError("invalid interactive rowBound", undefined, "INVALID_RESPONSE", undefined, payloadData);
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
  if (hasMember(payloadData, "scopeSummary")) {
    if (!checker || !validScopeSummary(payload.scopeSummary)) {
      throw new KaizenError("invalid interactive scopeSummary", undefined, "INVALID_RESPONSE", undefined, payloadData);
    }
    normalized.scopeSummary = knownAggregates(payload.scopeSummary);
  }
  if (hasMember(payloadData, "receipt") && (!checker || !payload.tenantScope ||
      !validReceipt(payload.receipt, payload.result?.sql, payload.tenantScope.checker, checker.mysql, payload.rowBound, payload.reporting))) {
    throw new KaizenError("invalid interactive receipt", undefined, "INVALID_RESPONSE", undefined, payloadData);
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
    if (!validStatelessForm(cl)) {
      throw new KaizenError("invalid stateless clarification", undefined, "INVALID_RESPONSE", undefined, payloadData);
    }
  }
  return normalized;
}

/** Sends a mint request as it is and checks the reply. mintTenantToken checks the
 * request first. kai.tenant() leaves the tenant's value to the server. */
export async function requestTenantToken(
  http: HttpClient, path: string, req: AkumaTenantTokenRequest,
): Promise<AkumaTenantTokenResponse> {
  const { tenantValue, tenantSchema, ttlSeconds, timezone, allowSqlVerify, exportMaxRows } = req;
  // Sent only when they are set, because an older server refuses the members.
  const token = await http.post<unknown>(path, {
    tenantValue, tenantSchema, ttlSeconds, timezone, allowSqlVerify: allowSqlVerify || undefined, exportMaxRows,
  });
  if (!isObject(token) || typeof token.token !== "string" || !token.token.startsWith("kzt_v1.") ||
      missingStringField(token, ["sourceId", "expiresAt"]) ||
      !integerAtLeast(token.policyRevision, 1) || (token.mode !== "column_scope" && token.mode !== "schema_per_tenant") ||
      token.timezone !== timezone || token.exportMaxRows !== exportMaxRows) {
    throw new KaizenError("invalid tenant token response", undefined, "INVALID_RESPONSE");
  }
  return token as unknown as AkumaTenantTokenResponse;
}

export class AkumaClient {
  constructor(private http: HttpClient) {}

  /** Translate natural language to SQL */
  async query(req: AkumaQueryRequest): Promise<AkumaQueryResponse> {
    // The legacy route takes none of these members: send a copy without them,
    // leaving the caller's object and every other member unchanged.
    const body: Partial<AkumaInteractiveQueryRequest> = { ...req };
    delete body.metricAction;
    delete body.execution;
    delete body.receipts;
    delete body.clarifications;
    delete body.clarificationReply;
    delete body.followUp;
    return this.http.post<AkumaQueryResponse>("/v1/akuma/query", body);
  }

  /** Run a fresh query through the interactive Akuma protocol. Answer a
   * needs_clarification response with consumeClarification or, when its kind is
   * tenant_stateless, by sending the request that answerClarification builds. */
  async queryInteractive(req: AkumaInteractiveQueryRequest): Promise<AkumaInteractiveQueryResponse> {
    const response = await this.http.post<unknown>("/v1/akuma/queries/interactive", req);
    return parseAkumaInteractiveResponse(response);
  }

  /** Prove SQL that you already have for the tenant of the client's token, which
   * must have been minted with allowSqlVerify. A proven statement comes back
   * completed, as a query reply does. executeVerifiedResult runs it, and
   * executeVerifiedStream does when rowBound.cap is above 1,000. A refused one
   * comes back abstained with a code. A completed reply that is not for this
   * request is an INVALID_RESPONSE. Verification is not permission to run SQL that
   * an end user wrote. */
  async verifyTenantSql(req: AkumaVerifyTenantSqlRequest): Promise<AkumaInteractiveQueryResponse> {
    if (!isObject(req) || !nonEmptyString(req.sql) || !nonEmptyString(req.dialect) ||
        (req.maxRows !== undefined && !integerAtLeast(req.maxRows, 0)) ||
        (req.rebound !== undefined && !(typeof req.rebound?.receipt === "string" && req.rebound.receipt.startsWith("kzr_v1.")))) {
      throw new KaizenError("invalid tenant SQL verification request", undefined, "INVALID_REQUEST");
    }
    const { sql, dialect, maxRows, execution, rebound } = req;
    const probe = execution?.rowProbe === true;
    const zoned = execution?.sessionTimezone === true;
    const requested = maxRows || DEFAULT_ROW_CAP; // 0 asks for the default too
    const cap = probe ? requested : Math.min(requested, DEFAULT_ROW_CAP);
    const response = await this.http.post<unknown>("/v1/akuma/queries/verify", { sql, dialect, maxRows, execution, rebound });
    const reply = parseAkumaInteractiveResponse(response);
    // The parser has checked each member and that they match each other. What is
    // left is that they prove this SQL on the terms of this request.
    const { tenantScope, rowBound } = reply;
    // A verification runs nothing, so no transaction can be behind its proof. A
    // time zone needs the caller's word that the SQL will run in it.
    const checker = tenantScope && TENANT_SCOPE_CHECKERS[tenantScope.checker];
    // A re-bound may change only the number after the last LIMIT, to the reply's own.
    // Nothing may follow that number.
    const at = sql.lastIndexOf(" LIMIT ");
    const replaceable = at >= 0 && /^[1-9][0-9]*$/.test(sql.slice(at + " LIMIT ".length));
    const proven = rebound ? replaceable && `${sql.slice(0, at)} LIMIT ${rowBound?.sqlLimit}` : sql;
    if (reply.status === "completed" && !(
      reply.result?.sql === proven && checker && rowBound && reply.scopeSummary &&
      !checker.dbTxn && (zoned || !checker.sessionTz) &&
      dialect.toLowerCase() === (checker.mysql ? "mysql" : "postgres") &&
      rowBound.source === (rebound ? "injected" : "saved") && (rowBound.rebound === true) === (rebound !== undefined) &&
      rowBound.cap === cap && rowBound.probeRequested === probe)) {
      throw new KaizenError("completed verification does not match the request", undefined, "INVALID_RESPONSE",
        undefined, isObject(response) ? response : undefined);
    }
    return reply;
  }

  /** Execute an unmodified, tenant-scoped API reply on an idle local connection
   * to PostgreSQL, MySQL or MariaDB. The reply's checker selects the database. A
   * reply with a time zone runs in that zone. It needs a pool, or a client that
   * the runner can close with release() or end().
   * Prefer executeVerifiedResult, which also says whether the rows are complete.
   * This method throws KaizenResultTruncatedError when a row probe shows that
   * they are not. */
  async executeVerified<TRow = Record<string, unknown>>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaVerifiedExecutor<TRow>,
    options: AkumaExecuteVerifiedOptions,
  ): Promise<TRow[]> {
    const { rows } = await this.runVerified(reply, executor, options, ({ rowCap, truncation }) => {
      if (truncation === "exact") throw new KaizenResultTruncatedError(rowCap as number);
    });
    return rows;
  }

  /** Execute a reply as executeVerified does, and report whether the row cap was
   * reached. It never returns more than rowCap rows, and refuses a reply whose cap
   * is above 1,000: executeVerifiedStream runs those. */
  async executeVerifiedResult<TRow = Record<string, unknown>>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaVerifiedExecutor<TRow>,
    options: AkumaExecuteVerifiedOptions,
  ): Promise<AkumaVerifiedResult<TRow>> {
    return this.runVerified(reply, executor, options);
  }

  /** Execute a reply as executeVerifiedResult does and pass the rows to onRows in
   * batches, so it can run a reply whose row cap is above 1,000. onRows is never
   * called again after it threw or rejected.
   *
   * The rows are final only when the promise resolves. After an error, the last
   * COMMIT included, discard every batch: write to a temporary name and rename it
   * once you have the result.
   *
   * onRows gets a signal that fires when the run ends early, and must settle then.
   * One that does not is left behind, and the run rejects with the code
   * STREAM_SINK_TIMEOUT. Keep it asynchronous: while it blocks the event loop, no
   * timeout can fire. It must not use the connection of the run.
   *
   * Pass a pg pool or client, version 8.21 or later, or a mysql2/promise pool or
   * connection. After an error a client or connection of yours may be closed. */
  async executeVerifiedStream<TRow = Record<string, unknown>>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaStreamExecutor,
    options: AkumaStreamVerifiedOptions,
    onRows: (rows: TRow[], signal: AbortSignal) => void | Promise<void>,
  ): Promise<AkumaStreamResult> {
    const { batchRows = 1000 } = options ?? {};
    if (!integerAtLeast(batchRows, 100) || batchRows > 5000) {
      throw new KaizenError("Invalid batchRows", undefined, "INVALID_REQUEST");
    }
    return this.streamVerified(reply, executor, options, onRows, batchRows);
  }

  // Accepts any positive batchRows, for tests.
  private async streamVerified<TRow>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaStreamExecutor,
    options: AkumaStreamVerifiedOptions,
    onRows: (rows: TRow[], signal: AbortSignal) => void | Promise<void>,
    batchRows: number,
  ): Promise<AkumaStreamResult> {
    if (typeof onRows !== "function") throw new KaizenError("A sink is required", undefined, "INVALID_REQUEST");
    const { bound, sql, mysql, tenantId, rlsSetting, timezone, timeoutMs } = this.checkVerified(reply,
      { ...options, timeoutMs: options?.timeoutMs ?? 30000 });
    if (!bound) throw new KaizenError("This runner needs a reply with a rowBound", undefined, "INVALID_REQUEST");
    if (typeof executor === "function") {
      throw new KaizenError("Export needs a pool or a client, not a function executor.", undefined, "INVALID_REQUEST");
    }
    const run = new RowStream(bound, batchRows, timeoutMs, options.signal, onRows);
    try {
      run.check(); // before a pool opens a connection for it
      if (mysql) await streamMySql(run, sql, timeoutMs, executor);
      else await streamPostgres(run, executor, sql, { timezone, tenantId, rlsSetting });
    } finally {
      run.stop();
    }
    const truncation = truncationOf(bound, run.fetched);
    return {
      rowCount: run.passed, rowCap: bound.cap, truncation,
      truncated: truncation === "exact" || truncation === "possible",
    };
  }

  // Every check that needs no connection.
  private checkVerified(reply: AkumaInteractiveQueryResponse, options: AkumaExecuteVerifiedOptions) {
    // The caller still holds the reply while the query runs. Every check and
    // every count uses this one copy, so a later change cannot lift the cap.
    const rowBound = reply?.rowBound;
    const bound = isObject(rowBound) ? Object.freeze({ ...rowBound }) : rowBound;
    const scope = reply?.tenantScope;
    const checker = validTenantScope(scope);
    if (reply?.status !== "completed" || (reply.code !== undefined && reply.code !== "") ||
        (reply.result?.error !== undefined && reply.result.error !== "") ||
        !nonEmptyString(reply.result?.sql) || !scope || !checker ||
        (scope.scopedTables === 0 && scope.sharedReferenceTables === 0)) {
      throw new KaizenError("Expected completed SQL with a verified tenant scope", undefined, "INVALID_REQUEST");
    }
    if (!validReporting(reply)) {
      throw new KaizenError("Expected a valid reporting receipt and column metadata", undefined, "INVALID_REQUEST");
    }
    const expectedHash = options?.expectedReportingContractHash;
    if (expectedHash !== undefined && reply.reporting?.contractHash !== expectedHash) {
      throw new KaizenError("The reply was not checked against the expected reporting contract", undefined, "REPORTING_CONTRACT_MISMATCH");
    }
    const timezone = reply.reporting?.timezone;
    const expectedTimezone = options?.expectedTimezone;
    if (expectedTimezone !== undefined && timezone !== expectedTimezone) {
      throw new KaizenError("The reply does not have the expected time zone", undefined, "TIMEZONE_MISMATCH");
    }
    if (!validRowBound(bound, checker)) {
      throw new KaizenError("Expected a rowBound that matches the reply's checker", undefined, "INVALID_REQUEST");
    }
    const sql = singleStatement(reply.result.sql);
    // The row bound describes these exact bytes, so nothing may be trimmed.
    if (bound && sql !== reply.result.sql) {
      throw new KaizenError("Expected the reply's SQL unchanged", undefined, "INVALID_REQUEST");
    }
    const { mysql } = checker;
    if (reply.scopeSummary !== undefined && !validScopeSummary(reply.scopeSummary)) {
      throw new KaizenError("Expected the reply's scopeSummary unchanged", undefined, "INVALID_REQUEST");
    }
    if (reply.receipt !== undefined &&
        !validReceipt(reply.receipt, sql, scope.checker, mysql, bound, reply.reporting)) {
      throw new KaizenError("Expected a receipt that matches the reply", undefined, "INVALID_REQUEST");
    }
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
    if (mysql && rlsSetting) throw new KaizenError("rlsSetting is PostgreSQL only", undefined, "INVALID_REQUEST");
    return { bound, sql, mysql, tenantId, rlsSetting, timezone, timeoutMs };
  }

  // check sees the bounded result inside the transaction, so rows it refuses never
  // reach a callback executor. The result leaves only after the transaction ends.
  private async runVerified<TRow>(
    reply: AkumaInteractiveQueryResponse,
    executor: AkumaVerifiedExecutor<TRow>,
    options: AkumaExecuteVerifiedOptions,
    check?: (result: AkumaVerifiedResult<TRow>) => void,
  ): Promise<AkumaVerifiedResult<TRow>> {
    const { bound, sql, mysql, tenantId, rlsSetting, timezone, timeoutMs } = this.checkVerified(reply, options);
    if (bound && bound.cap > DEFAULT_ROW_CAP) {
      throw new KaizenError(
        `This runner reads at most ${DEFAULT_ROW_CAP} rows and the reply's cap is ${bound.cap}. Use executeVerifiedStream.`,
        undefined, "INVALID_REQUEST");
    }
    const accept = (fetched: TRow[]) => {
      const result = boundRows(bound, fetched);
      check?.(result);
      return result;
    };
    if (mysql) return executeVerifiedMySql(sql, timeoutMs, executor, accept);

    let releaseErr: Error | boolean | undefined;
    // Invariants:
    //  1. PostgreSQL gives a constant such as '2026-03-01' the time zone in which
    //     it parses the statement. So the SQL is sent as text only, which pg
    //     parses each time, after the same transaction has set the reply's zone.
    //  2. A connection that the runner can close is closed when ROLLBACK fails or
    //     does not end in time. The next user must not get an open transaction.
    const run = async (client: AkumaPgClientLike, closes: boolean): Promise<AkumaVerifiedResult<TRow>> => {
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [timeoutMs + "ms"]);
        if (timezone !== undefined) await setTimezone((text, values) => client.query(text, values), timezone);
        if (rlsSetting) {
          await client.query("SELECT pg_catalog.set_config($1, $2, true)", [rlsSetting, tenantId]);
        }
        const { rows: fetched, fields } = await client.query<TRow>(sql);
        // Row objects keep only the last value of a repeated column name.
        if (fields && new Set(fields.map(field => field.name)).size !== fields.length) {
          throw new KaizenError("Query returned duplicate column names", undefined, "INVALID_RESPONSE");
        }
        const result = accept(fetched);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          const rollback = client.query("ROLLBACK");
          await (closes ? startCleanup()(rollback) : rollback);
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
    const refuseZone = (message: string) => new KaizenError(message, undefined, "INVALID_REQUEST");
    if (typeof executor === "function") {
      if (timezone !== undefined) throw refuseZone("a time zone reply requires a pool or a client, not a function executor");
      return runCallback(executor, client => run(client as AkumaPgClientLike, false));
    }
    if (isPgPool(executor)) {
      const client: AkumaPgClientLike & Partial<Record<"on" | "off", (event: "error", listener: () => void) => unknown>> =
        await executor.connect();
      // pg reports a lost connection with an event too, which ends the process
      // when nothing listens. The query that fails tells the caller.
      const lost = () => undefined;
      client.on?.("error", lost);
      try {
        let result: AkumaVerifiedResult<TRow>;
        try {
          if (timezone !== undefined && typeof client.release !== "function") {
            throw refuseZone("a time zone reply requires a pool whose clients have release()");
          }
          result = await run(client, true);
        } catch (error) {
          try {
            client.release?.(releaseErr);
          } catch {
            // The query error explains the failure. Keep it.
          }
          throw error;
        }
        client.release?.();
        return result;
      } finally {
        client.off?.("error", lost);
      }
    }
    if (typeof (executor as Partial<AkumaPgClientLike> | null)?.query === "function") {
      const client = executor as AkumaPgClientLike;
      // The caller of a reply without a zone closes its own client, as before.
      if (timezone === undefined) return run(client, false);
      if (typeof client.release !== "function" && typeof client.end !== "function") {
        throw refuseZone("a time zone reply requires a client with release() or end()");
      }
      try {
        return await run(client, true);
      } catch (error) {
        if (releaseErr) await closeClient(client, releaseErr);
        throw error;
      }
    }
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
    if (isStatelessToken(req.clarificationToken)) {
      throw new KaizenError("This clarification is stateless. Answer it with answerClarification and queryInteractive",
        undefined, "INVALID_REQUEST");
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
        ...(req.execution !== undefined && { execution: req.execution }),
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

  /** Replace the policy, which invalidates earlier tenant tokens. `expectedRevision`
   * is the `policyRevision` that was read, and 0 means that the source has no policy.
   * When it is not the live one, the error is HTTP 409 with `code:
   * tenant_policy_conflict` and nothing changes: read the policy again. A server
   * without this check returns HTTP 400. Do not send the policy again without it. */
  async upsertTenantPolicy(
    sourceId: string, policy: AkumaTenantPolicyInput, options: { expectedRevision?: number } = {},
  ): Promise<AkumaSourceTenantPolicy> {
    const path = tenantPath(sourceId, "tenant-policy");
    const body = writablePolicy(policy);
    if (!isObject(options) || (options.expectedRevision !== undefined && !isRevision(options.expectedRevision, 0))) {
      throw new KaizenError("invalid expectedRevision", undefined, "INVALID_REQUEST");
    }
    return parseTenantPolicy(await this.http.request("PUT", path, { ...body, expectedRevision: options.expectedRevision }));
  }

  /** Check a policy as upsertTenantPolicy would, and store nothing: tokens stay
   * valid. The problems of an invalid policy with `tableScopes` are in the
   * error's `data`. */
  async validateTenantPolicy(sourceId: string, policy: AkumaTenantPolicyInput): Promise<AkumaTenantPolicyValidation> {
    const path = tenantPath(sourceId, "tenant-policy/validate");
    const result = await this.http.post<unknown>(path, writablePolicy(policy));
    if (!isObject(result) || result.valid !== true || !validReturnedPolicy(result.policy) ||
        !Array.isArray(result.resolution) || !Array.from(result.resolution).every(validTableResolution) ||
        !validPolicyWarnings(result.warnings)) {
      throw new KaizenError("invalid tenant policy validation response", undefined, "INVALID_RESPONSE");
    }
    return result as unknown as AkumaTenantPolicyValidation;
  }

  async deleteTenantPolicy(sourceId: string): Promise<void> {
    await this.http.deleteNoContent(tenantPath(sourceId, "tenant-policy"));
  }

  /** List the policies that were live, the newest first. `before` is the `nextBefore`
   * of the previous page. */
  async listTenantPolicyVersions(
    sourceId: string, options: { limit?: number; before?: number } = {},
  ): Promise<AkumaTenantPolicyVersionList> {
    const path = tenantPath(sourceId, "tenant-policy/versions");
    if (!isObject(options) || (options.limit !== undefined && (!integerAtLeast(options.limit, 1) || options.limit > 100)) ||
        (options.before !== undefined && !isRevision(options.before, 1))) {
      throw new KaizenError("invalid tenant policy versions page", undefined, "INVALID_REQUEST");
    }
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.before !== undefined) params.set("before", String(options.before));
    const query = params.toString();
    const page = await this.http.get<unknown>(query ? `${path}?${query}` : path);
    if (!isObject(page) || !Array.isArray(page.versions) || !page.versions.every(validPolicyVersion) ||
        (page.nextBefore !== undefined && !integerAtLeast(page.nextBefore, 1))) {
      throw new KaizenError("invalid tenant policy versions response", undefined, "INVALID_RESPONSE");
    }
    return page as unknown as AkumaTenantPolicyVersionList;
  }

  /** Read one version with its policy. */
  async getTenantPolicyVersion(sourceId: string, revision: number): Promise<AkumaTenantPolicyVersion> {
    const version = await this.http.get<unknown>(versionPath(sourceId, revision));
    if (!validPolicyVersion(version) || version.policyRevision !== revision ||
        (version.policy === undefined) !== (version.event === "deleted")) {
      throw new KaizenError("invalid tenant policy version response", undefined, "INVALID_RESPONSE");
    }
    return version;
  }

  /** List what changes from one policy to the other. */
  async diffTenantPolicyVersions(sourceId: string, from: AkumaPolicyDiffSide, to: AkumaPolicyDiffSide): Promise<AkumaPolicyDiff> {
    const path = tenantPath(sourceId, "tenant-policy/versions/diff");
    if (![from, to].every((side) => side === "live" || side === "draft" || isRevision(side, 1))) {
      throw new KaizenError("invalid tenant policy versions to compare", undefined, "INVALID_REQUEST");
    }
    const query = new URLSearchParams({ from: String(from), to: String(to) });
    const diff = await this.http.get<unknown>(`${path}?${query}`);
    if (!isObject(diff) || diff.from !== String(from) || diff.to !== String(to) ||
        !Array.isArray(diff.changes) || !diff.changes.every(validPolicyChange)) {
      throw new KaizenError("invalid tenant policy diff response", undefined, "INVALID_RESPONSE");
    }
    return diff as unknown as AkumaPolicyDiff;
  }

  /** Make the policy of an earlier version the live one. It is stored as a new
   * revision, so every earlier tenant token becomes invalid. The reporting contract
   * stays as it is. When a revision in the request is not the live one, the error is
   * HTTP 409 and nothing changes: read both again. */
  async restoreTenantPolicyVersion(
    sourceId: string, revision: number, request: AkumaRestoreTenantPolicyRequest,
  ): Promise<AkumaRestoredTenantPolicy> {
    const path = versionPath(sourceId, revision, "/restore");
    const body = reviewedWrite(request);
    if (!body || (request.clearTableScopes !== undefined && typeof request.clearTableScopes !== "boolean")) {
      throw new KaizenError("invalid tenant policy restore request", undefined, "INVALID_REQUEST");
    }
    const restored = parseTenantPolicy(await this.http.post(path, { ...body, clearTableScopes: request.clearTableScopes })) as AkumaRestoredTenantPolicy;
    if (restored.tokensInvalidated !== true || restored.restoredFromRevision !== revision || !restored.warnings ||
        !validContractIdentity(restored.contractKept)) {
      throw new KaizenError("invalid tenant policy restore response", undefined, "INVALID_RESPONSE");
    }
    return restored;
  }

  /** Read the source's draft, and check it against what is live now. A source without
   * a draft is a 404. */
  async getTenantPolicyDraft(sourceId: string): Promise<AkumaTenantPolicyDraft> {
    return parsePolicyDraft(await this.http.get(tenantPath(sourceId, "tenant-policy/draft")));
  }

  /** Store the source's draft, or replace it. The live policy does not change. A policy
   * that breaks the rules is stored, and the `problems` of the draft say why it cannot
   * be activated. */
  async setTenantPolicyDraft(sourceId: string, draft: AkumaTenantPolicyDraftInput): Promise<AkumaTenantPolicyDraft> {
    const path = tenantPath(sourceId, "tenant-policy/draft");
    return parsePolicyDraft(await this.http.request("PUT", path, writableDraft(draft)));
  }

  async deleteTenantPolicyDraft(sourceId: string): Promise<void> {
    await this.http.deleteNoContent(tenantPath(sourceId, "tenant-policy/draft"));
  }

  /** Make the draft the live policy, with what it says about the reporting contract,
   * and discard it. Every earlier tenant token becomes invalid. When the draft or a
   * revision in the request is not the current one, the error is HTTP 409 and nothing
   * changes: read them again. */
  async activateTenantPolicyDraft(
    sourceId: string, request: AkumaActivateTenantPolicyDraftRequest,
  ): Promise<AkumaActivatedTenantPolicy> {
    const path = tenantPath(sourceId, "tenant-policy/draft/activate");
    const body = reviewedWrite(request);
    if (!body || !nonEmptyString(request.draftId) || !isDigest(request.draftDigest)) {
      throw new KaizenError("invalid tenant policy activation request", undefined, "INVALID_REQUEST");
    }
    const { draftId, draftDigest } = request;
    const activated = parseTenantPolicy(await this.http.post(path, { draftId, draftDigest, ...body })) as AkumaActivatedTenantPolicy;
    if (activated.tokensInvalidated !== true || !activated.warnings || !validContractIdentity(activated.reportingContract)) {
      throw new KaizenError("invalid tenant policy activation response", undefined, "INVALID_RESPONSE");
    }
    return activated;
  }

  /** Read the source's reporting contract with an owner's key. A source without one is a 404. */
  async getReportingContract(sourceId: string): Promise<AkumaSourceReportingContract> {
    return parseReportingContract(await this.http.get(tenantPath(sourceId, "reporting-contract")));
  }

  /** Store a contract, which every later tenant answer of the source must satisfy.
   * `expectedRevision` makes the write conditional, and 0 means that none is stored.
   * The problems of an invalid contract are in the error's `data`. */
  async setReportingContract(
    sourceId: string, contract: AkumaReportingContract, options: { expectedRevision?: number } = {},
  ): Promise<AkumaSourceReportingContract> {
    const path = tenantPath(sourceId, "reporting-contract");
    const expectedRevision = options?.expectedRevision;
    if (!isObject(contract) || (expectedRevision !== undefined && !integerAtLeast(expectedRevision, 0))) {
      throw new KaizenError("invalid reporting contract request", undefined, "INVALID_REQUEST");
    }
    return parseReportingContract(await this.http.request("PUT", path, { contract, expectedRevision }));
  }

  /** Remove the contract. Later tenant answers are not checked against one. */
  async deleteReportingContract(sourceId: string): Promise<void> {
    await this.http.deleteNoContent(tenantPath(sourceId, "reporting-contract"));
  }

  /** Check a contract against the source's schema and tenant policy, and store nothing. */
  async validateReportingContract(sourceId: string, contract: AkumaReportingContract): Promise<AkumaReportingContractValidation> {
    const path = tenantPath(sourceId, "reporting-contract/validate");
    if (!isObject(contract)) {
      throw new KaizenError("invalid reporting contract request", undefined, "INVALID_REQUEST");
    }
    const result = await this.http.post<unknown>(path, { contract });
    if (!isObject(result) || result.valid !== true || !validContractResult(result)) {
      throw new KaizenError("invalid reporting contract validation response", undefined, "INVALID_RESPONSE");
    }
    return result as unknown as AkumaReportingContractValidation;
  }

  /** Run checks against the source's stored tenant policy, or against another one that `target`
   * names, with an owner's key. Nothing is stored, and no SQL runs on any database. A report that comes back says nothing
   * by itself: read `summary.state`. The problems of a refused request are in the error's `data`. A
   * large run can take up to 40 seconds, longer than the default timeout of the client. */
  async replayPolicy(sourceId: string, request: AkumaPolicyReplayRequest): Promise<AkumaPolicyReplayReport> {
    const path = tenantPath(sourceId, "policy-replay");
    const { body, asked } = replayRequest(request, writablePolicy);
    return parseReplayReport(await this.http.post(path, body), asked);
  }

  /** Run checks against a schema, a policy and a reporting contract that the request brings. The
   * bundle is sent to Kaizen for the run and is not stored. */
  async evaluatePolicyReplay(bundle: AkumaPolicyReplayBundle): Promise<AkumaPolicyReplayReport> {
    const { body, asked } = replayBundle(bundle, writablePolicy);
    return parseReplayReport(await this.http.post("/v1/akuma/policy-replay/evaluate", body), asked);
  }

  /** The engine that runs the checks on the server. */
  async getPolicyReplayEngine(): Promise<AkumaPolicyReplayEngine> {
    return parseReplayEngine(await this.http.get("/v1/akuma/policy-replay/engine"));
  }

  /** Every check that is saved for the source, in the order of their keys. */
  async listPolicyTestCases(sourceId: string): Promise<AkumaSavedPolicyTestCase[]> {
    return parseSavedCases(await this.http.get(tenantPath(sourceId, "policy-test-cases")));
  }

  /** Keep a check with the source. A `caseKey` that is saved already is replaced. Whether its SQL
   * can be verified is not asked, so you can save one that must be refused. */
  async savePolicyTestCase(sourceId: string, input: AkumaSavedPolicyTestCaseInput): Promise<AkumaSavedPolicyTestCase> {
    const path = tenantPath(sourceId, "policy-test-cases");
    return parseSavedCase(await this.http.post(path, savedCase(input, true)));
  }

  /** Read one saved check by its `id`. */
  async getPolicyTestCase(sourceId: string, caseId: string): Promise<AkumaSavedPolicyTestCase> {
    return parseSavedCase(await this.http.get(testCasePath(sourceId, caseId)));
  }

  /** Replace all of a saved check but its `caseKey`, which can be left out and cannot change. */
  async updatePolicyTestCase(
    sourceId: string, caseId: string, input: Omit<AkumaSavedPolicyTestCaseInput, "caseKey"> & { caseKey?: string },
  ): Promise<AkumaSavedPolicyTestCase> {
    const path = testCasePath(sourceId, caseId);
    return parseSavedCase(await this.http.request("PUT", path, savedCase(input, false)));
  }

  async deletePolicyTestCase(sourceId: string, caseId: string): Promise<void> {
    await this.http.deleteNoContent(testCasePath(sourceId, caseId));
  }

  /** Delete every saved check of the source. */
  async deleteAllPolicyTestCases(sourceId: string): Promise<void> {
    await this.http.deleteNoContent(tenantPath(sourceId, "policy-test-cases?confirm=all"));
  }

  async mintTenantToken(sourceId: string, req: AkumaTenantTokenRequest): Promise<AkumaTenantTokenResponse> {
    const path = tenantPath(sourceId, "tenant-tokens");
    if (!isObject(req) ||
        !((nonEmptyString(req.tenantValue) && req.tenantSchema === undefined) ||
          (nonEmptyString(req.tenantSchema) && req.tenantValue === undefined)) ||
        (req.ttlSeconds !== undefined && (!integerAtLeast(req.ttlSeconds, 60) || req.ttlSeconds > 86400)) ||
        (req.timezone !== undefined && !validTimezone(req.timezone)) ||
        (req.allowSqlVerify !== undefined && typeof req.allowSqlVerify !== "boolean") ||
        (req.exportMaxRows !== undefined && (!integerAtLeast(req.exportMaxRows, DEFAULT_ROW_CAP + 1) || req.exportMaxRows > 100000))) {
      throw new KaizenError("invalid tenant token request", undefined, "INVALID_REQUEST");
    }
    return requestTenantToken(this.http, path, req);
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

  /** What tenant queries were refused on or filtered on, with what to do about it now. */
  async listSuggestions(sourceId: string, filters: AkumaListSuggestionsRequest = {}): Promise<AkumaSuggestionsResponse> {
    const path = tenantPath(sourceId, "suggestions");
    if (!isObject(filters) || (filters.days !== undefined && !validSuggestionDays(filters.days))) {
      throw new KaizenError("invalid suggestions filters", undefined, "INVALID_REQUEST");
    }
    const { days } = filters;
    const result = await this.http.get<unknown>(days === undefined ? path : `${path}?days=${days}`);
    if (!validSuggestions(result, days)) {
      throw new KaizenError("invalid suggestions response", undefined, "INVALID_RESPONSE");
    }
    return result;
  }

  /** The names of a source's stored tables and columns. The API reads what is stored and opens
   * no connection to the database. */
  async getSchemaInventory(sourceId: string): Promise<AkumaSchemaInventory> {
    const result = await this.http.get<unknown>(tenantPath(sourceId, "schema-inventory"));
    if (!validSchemaInventory(result)) {
      throw new KaizenError("invalid schema inventory response", undefined, "INVALID_RESPONSE");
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

  /** Persist a manual schema source for Akuma query generation. To replace the schema of a
   * source that has a tenant policy, set `expectedTenantPolicyRevision`, and `tenantPolicy`
   * when the policy changes with it. An error with a status from 400 to 499 means that nothing
   * was written. After any other error the outcome is unknown: read the policy again before
   * you repeat the request. */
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
