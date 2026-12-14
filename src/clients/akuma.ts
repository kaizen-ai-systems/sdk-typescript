import { KaizenError } from "../core/errors";
import { HttpClient } from "../core/http";
import {
  AkumaCheckConfirmedDecodeCompatibleResponse,
  AkumaCheckConfirmedDecodeRefusedResponse,
  AkumaCheckConfirmedDecodeRequest,
  AkumaCheckConfirmedDecodeResponse,
  AkumaClarification,
  AkumaConfirmConfirmedDecodeRequest,
  AkumaConfirmedDecodeDrift,
  AkumaConfirmedDecodeMutationResponse,
  AkumaConfirmedSemantic,
  AkumaListConfirmedDecodesResponse,
  AkumaRevokeConfirmedDecodeRequest,
  AkumaInteractiveQueryRequest,
  AkumaCreateMetricDefinitionRequest,
  AkumaCreateMetricDefinitionResponse,
  AkumaListMetricDefinitionsResponse,
  AkumaForgetMetricDefinitionResponse,
  AkumaCreateSourceRequest,
  AkumaExplainResponse,
  AkumaInteractiveConsumeRequest,
  AkumaInteractiveQueryResponse,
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
const confirmedDecodeTargetFields = [
  ...confirmedDecodeColumnFields,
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
  const missing = missingStringField(value, confirmedDecodeColumnFields);
  return missing ? `${field}.${missing} must be a non-empty string` : undefined;
}

/** Problem with a catalog-verified target (seven names, optional scopeColumn), if any. */
function confirmedDecodeTargetProblem(field: string, value: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  const missing = missingStringField(value, confirmedDecodeTargetFields);
  if (missing) return `${field}.${missing} must be a non-empty string`;
  return optionalStringsProblem(field, value, ["scopeColumn"]);
}

/** Problem with an owner selection (codeToMeaning map, required nullable
 * categoryOrScope), if any. */
function confirmedDecodeSelectionProblem(field: string, value: unknown): string | undefined {
  if (!isObject(value)) return `${field} must be an object`;
  if (!isObject(value.codeToMeaning) || Object.values(value.codeToMeaning).some((label) => typeof label !== "string")) {
    return `${field}.codeToMeaning must be an object of strings`;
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
      confirmedDecodeSelectionProblem("preview", response.preview) ??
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
      confirmedDecodeSelectionProblem("active entry selection", entry.selection) ??
      confirmedDecodeDigestsProblem("active entry digests", entry.digests);
    if (problem) return problem;
  }
  for (const entry of response.drifted) {
    const problem = confirmedDecodeDriftProblem(entry);
    if (problem) return `drifted ${problem}`;
  }
  return undefined;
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

  /** Verify a lookup-table decode of a source column (default-off). Branch on
   * `verdict`: only `DataCompatible` returns a `verificationId` to confirm. */
  async checkConfirmedDecode(sourceId: string, req: AkumaCheckConfirmedDecodeRequest): Promise<AkumaCheckConfirmedDecodeResponse> {
    const path = confirmedDecodesPath(sourceId, "/check");
    if (!isObject(req)) {
      throw new KaizenError("check request is required", undefined, "INVALID_REQUEST");
    }
    return parseCheckConfirmedDecodeResponse(await this.http.post<unknown>(path, req));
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

  /** Delete a persisted Akuma data source */
  async deleteSource(id: string): Promise<AkumaSourceMutationResponse> {
    return this.http.request<AkumaSourceMutationResponse>("DELETE", `/v1/akuma/sources/${id}`);
  }

  /** Trigger an immediate live sync for a persisted Akuma data source */
  async syncSource(id: string): Promise<AkumaSourceMutationResponse> {
    return this.http.post<AkumaSourceMutationResponse>(`/v1/akuma/sources/${id}/sync`, {});
  }
}
