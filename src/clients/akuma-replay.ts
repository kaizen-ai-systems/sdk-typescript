import { KaizenError } from "../core/errors";
import type {
  AkumaColumn, AkumaPolicyReplayBundle, AkumaPolicyReplayDetail, AkumaPolicyReplayEngine, AkumaPolicyReplayReport, AkumaPolicyReplayRequest,
  AkumaSavedPolicyTestCase, AkumaSavedPolicyTestCaseInput, AkumaTable, AkumaTenantPolicyInput,
} from "../types/akuma";

const REPORT_SCHEMA = "kaizen.policy_replay_report/v1";
const MAX_CASES = 200;

/** Copies the writable members of a policy, and throws when it is no policy. */
type WritablePolicy = (policy: AkumaTenantPolicyInput) => AkumaTenantPolicyInput;

/** What a report must agree with: it answers one request. Only the server knows how many checks
 * are saved. */
interface Asked { cases: number | "saved"; baseline: boolean; detail: AkumaPolicyReplayDetail }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidRequest(): KaizenError {
  return new KaizenError("invalid policy replay request", undefined, "INVALID_REQUEST");
}

/** Whether the object has none but these members. One that would be left out of the
 * request can be a selector that the caller relies on, such as a baseline. */
function closed(value: object, members: readonly string[]): boolean {
  return Object.entries(value).every(([name, member]) => member === undefined || members.includes(name));
}

/** The server says what is wrong with a check, and where. */
function validCases(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_CASES && Array.from(value).every(record);
}

function validDetail(value: unknown): boolean {
  return value === undefined || value === "redacted" || value === "full";
}

/** Without `reportingContract` the member is left out, which is not the same as null. */
function validContract(value: unknown): boolean {
  return value === undefined || value === null || record(value);
}

export function replayRequest(request: AkumaPolicyReplayRequest, writable: WritablePolicy): { body: unknown; asked: Asked } {
  const { target, cases, baseline, detail } = record(request) ? request : ({} as Partial<AkumaPolicyReplayRequest>);
  if (!record(target) || !record(cases) || !closed(request, ["target", "cases", "baseline", "detail"]) ||
      !(cases.kind === "inline" ? validCases(cases.items) && closed(cases, ["kind", "items"]) : cases.kind === "saved" && closed(cases, ["kind"])) ||
      (baseline !== undefined && baseline !== "live") || !validDetail(detail)) {
    throw invalidRequest();
  }
  return {
    body: { target: replayTarget(target, writable), cases: cases.kind === "inline" ? { kind: "inline", items: cases.items } : { kind: "saved" }, baseline, detail },
    asked: { cases: cases.kind === "inline" ? cases.items.length : "saved", baseline: baseline !== undefined, detail: detail ?? "redacted" },
  };
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function replayTarget(target: AkumaPolicyReplayRequest["target"], writable: WritablePolicy): unknown {
  switch (target.kind) {
    case "live":
      if (closed(target, ["kind"])) return { kind: "live" };
      break;
    case "candidate":
      if (validContract(target.reportingContract) && closed(target, ["kind", "policy", "reportingContract"])) {
        return { kind: "candidate", policy: writable(target.policy), reportingContract: target.reportingContract };
      }
      break;
    case "draft":
      if (text(target.draftId) && (target.draftVersion === undefined || positive(target.draftVersion)) && closed(target, ["kind", "draftId", "draftVersion"])) {
        return { kind: "draft", draftId: target.draftId, draftVersion: target.draftVersion };
      }
      break;
    case "revision":
      if (positive(target.policyRevision) && closed(target, ["kind", "policyRevision"])) return { kind: "revision", policyRevision: target.policyRevision };
      break;
    case "restore_preview":
      if (positive(target.policyRevision) && (target.clearTableScopes === undefined || typeof target.clearTableScopes === "boolean") &&
          closed(target, ["kind", "policyRevision", "clearTableScopes"])) {
        return { kind: "restore_preview", policyRevision: target.policyRevision, clearTableScopes: target.clearTableScopes };
      }
  }
  throw invalidRequest();
}

function validTable(table: unknown): boolean {
  return record(table) && closed(table, ["name", "description", "columns", "primaryKey", "foreignKeys", "uniqueKeys", "facts"]) &&
    Array.isArray(table.columns) &&
    Array.from(table.columns).every((column) => record(column) && closed(column, ["name", "type", "nullable", "description", "examples", "facts"]));
}

/** Only what a check can read. Descriptions and examples stay here. */
function replayTable({ name, columns, primaryKey, foreignKeys, uniqueKeys, facts }: AkumaTable): AkumaTable {
  return {
    name, primaryKey, foreignKeys, uniqueKeys, facts,
    columns: columns.map(({ name: column, type, nullable, facts: known }: AkumaColumn) => ({ name: column, type, nullable, facts: known })),
  };
}

export function replayBundle(bundle: AkumaPolicyReplayBundle, writable: WritablePolicy): { body: unknown; asked: Asked } {
  const { dialect, schema, policy, reportingContract, cases, pin, detail } = record(bundle) ? bundle : ({} as Partial<AkumaPolicyReplayBundle>);
  if (typeof dialect !== "string" || !record(schema) || !Array.isArray(schema.tables) || !Array.from(schema.tables).every(validTable) ||
      !closed(bundle, ["dialect", "schema", "policy", "reportingContract", "cases", "pin", "detail"]) || !closed(schema, ["keyEvidence", "tables"]) ||
      !validContract(reportingContract) || !validCases(cases) || !validDetail(detail) ||
      (pin !== undefined && !(record(pin) && closed(pin, ["schemaDigest", "policyDigest", "contractHash"])))) {
    throw invalidRequest();
  }
  return {
    body: {
      dialect, schema: { keyEvidence: schema.keyEvidence, tables: schema.tables.map(replayTable) },
      policy: writable(policy as AkumaTenantPolicyInput), reportingContract, cases, pin, detail,
    },
    asked: { cases: cases.length, baseline: false, detail: detail ?? "redacted" },
  };
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const texts = (value: unknown, members: readonly string[]): value is Record<string, unknown> => record(value) && members.every((name) => text(value[name]));
const counts = (value: unknown, members: readonly string[]): value is Record<string, unknown> => record(value) && members.every((name) => count(value[name]));

const validTarget = (value: unknown) => texts(value, ["kind", "state", "dialect", "contractSource"]);

function validCase(value: unknown, index: number): value is Record<string, unknown> {
  return texts(value, ["verdict", "classification"]) && value.ordinal === index + 1 &&
    texts(value.expected, ["outcome"]) && texts(value.actual, ["outcome"]) &&
    Array.isArray(value.mismatches) && value.mismatches.every((mismatch) => texts(mismatch, ["path"]));
}

function validReport(value: unknown, asked: Asked): boolean {
  if (!record(value) || value.schema !== REPORT_SCHEMA || value.detail !== asked.detail || !text(value.generatedAt) ||
      !texts(value.engine, ["origin", "version", "conformanceDigest"]) || !validTarget(value.target) ||
      (value.baseline !== undefined) !== asked.baseline || (asked.baseline && !validTarget(value.baseline)) ||
      typeof value.reportTruncated !== "boolean" || !Array.isArray(value.limitations) || !value.limitations.every(text)) {
    return false;
  }
  const { summary, cases } = value;
  if (!counts(summary, ["total", "passed", "failed", "unevaluated"]) || !text(summary.state) ||
      !counts(summary.classes, ["exposed", "lost", "changed", "stale", "fixed", "mismatch", "none"]) ||
      !Array.isArray(cases) || (asked.cases !== "saved" && cases.length !== asked.cases) || summary.total !== cases.length || !cases.every(validCase)) {
    return false;
  }
  // A caller that reads only the state must not be told more than the checks say.
  return summary.state !== "passed" ||
    (cases.length > 0 && summary.passed === summary.total && summary.failed === 0 && summary.unevaluated === 0 && !value.reportTruncated && cases.every(({ verdict }) => verdict === "pass"));
}

export function parseReplayReport(value: unknown, asked: Asked): AkumaPolicyReplayReport {
  if (!validReport(value, asked)) {
    throw new KaizenError("invalid policy replay report", undefined, "INVALID_RESPONSE");
  }
  return value as AkumaPolicyReplayReport;
}

export function parseReplayEngine(value: unknown): AkumaPolicyReplayEngine {
  if (!texts(value, ["version", "conformanceDigest"]) || !/^[0-9a-f]{64}$/.test(value.conformanceDigest as string)) {
    throw new KaizenError("invalid policy replay engine response", undefined, "INVALID_RESPONSE");
  }
  return value as unknown as AkumaPolicyReplayEngine;
}

const nullable = (value: unknown, valid: (value: unknown) => boolean) => value === null || valid(value);
/** Exactly one of the two members. */
const oneTenant = (value: unknown) => record(value) && closed(value, ["tenantValue", "tenantSchema"]) &&
  (value.tenantValue === undefined ? text(value.tenantSchema) : text(value.tenantValue) && value.tenantSchema === undefined);

const SAVED_MEMBERS = ["title", "origin", "sql", "tenant", "testDataAttested", "maxRows", "rowProbe", "exportMaxRows", "timezone", "expect", "enabled"];

/** A check as it is sent. One that nobody attested stays here. */
export function savedCase(input: Partial<AkumaSavedPolicyTestCaseInput>, named: boolean): unknown {
  if (!record(input) || !closed(input, ["caseKey", ...SAVED_MEMBERS]) || !texts(input, ["origin", "sql"]) || !oneTenant(input.tenant) || !texts(input.expect, ["outcome"]) ||
      input.testDataAttested !== true || (named || input.caseKey !== undefined) && !text(input.caseKey)) {
    throw new KaizenError("invalid policy test case", undefined, "INVALID_REQUEST");
  }
  return input;
}

function validSavedCase(value: unknown): value is AkumaSavedPolicyTestCase {
  return texts(value, ["id", "caseKey", "origin", "sql", "createdAt", "updatedAt"]) && typeof value.title === "string" && oneTenant(value.tenant) && texts(value.expect, ["outcome"]) &&
    value.testDataAttested === true && typeof value.rowProbe === "boolean" && typeof value.enabled === "boolean" &&
    nullable(value.capturedPolicyRevision, positive) && nullable(value.capturedEngine, text);
}

export function parseSavedCase(value: unknown): AkumaSavedPolicyTestCase {
  if (!validSavedCase(value)) {
    throw new KaizenError("invalid policy test case response", undefined, "INVALID_RESPONSE");
  }
  return value;
}

export function parseSavedCases(value: unknown): AkumaSavedPolicyTestCase[] {
  if (!record(value) || !Array.isArray(value.cases) || !value.cases.every(validSavedCase)) {
    throw new KaizenError("invalid policy test case list", undefined, "INVALID_RESPONSE");
  }
  return value.cases;
}
