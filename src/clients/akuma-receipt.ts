import { sha256Hex } from "../core/sha256";
import type { AkumaReportingReceipt, AkumaRowBound, AkumaScopeSummary, AkumaScopeSummaryUnit } from "../types/akuma";

// Invariants:
//  1. A receipt is decoded without its key, so these checks find a damaged or
//     mixed-up reply. They never prove that Kaizen wrote it.
//  2. Parsing and the runner use the same functions, and the runner calls them
//     before any I/O.

const MAX_BYTES = 4096; // after the prefix
const MAX_INTEGER = 999_999_999_999_999;
// JSON can escape half of a surrogate pair, which UTF-8 cannot hold.
const LONE_SURROGATE = /\p{Surrogate}/u;

// The claims of a version 1 receipt and their types, in wire order. Only the
// receipt of a reply with a time zone has tz.
const CLAIMS = {
  v: "number", typ: "string", kid: "number", uid: "string", sid: "string", tsh: "string", rev: "number", rc: "string",
  dia: "string", chk: "string", tz: "string", sql: "string", q: "string", org: "string", cap: "number", lim: "number",
  ls: "string", pb: "number", pr: "number", iat: "number", exp: "number", jti: "string",
} as const;
type Claims = { [K in Exclude<keyof typeof CLAIMS, "tz">]: (typeof CLAIMS)[K] extends "number" ? number : string } & { tz?: string };

/** The claims of a receipt, read under the server's strict rules. */
function decodeReceipt(receipt: unknown): Claims | undefined {
  if (typeof receipt !== "string" || receipt.length > "kzr_v1.".length + MAX_BYTES) return undefined;
  // The last character of a 32-byte signature has two unused bits, which are 0.
  const payload = /^kzr_v1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.exec(receipt)?.[1];
  if (payload === undefined) return undefined;
  let text: string;
  let claims: Record<string, unknown>;
  try {
    const bytes = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    if (btoa(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== payload) return undefined;
    // It throws on bytes that are not UTF-8, and keeps a byte order mark, which
    // JSON.parse refuses.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes, char => char.charCodeAt(0)));
    claims = Object(JSON.parse(text)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const exact: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(CLAIMS)) {
    const value = claims[name];
    if (name === "tz" && !("tz" in claims)) continue;
    if (typeof value !== type || typeof value === "string" && LONE_SURROGATE.test(value) ||
        typeof value === "number" && !(Number.isInteger(value) && value >= 0 && value <= MAX_INTEGER)) return undefined;
    exact[name] = value;
  }
  // An unknown, repeated or renamed claim does not encode back to the same text.
  return JSON.stringify(exact) === text && exact.v === 1 && exact.typ === "qr" ? exact as Claims : undefined;
}

/** Whether a receipt describes this reply. The checker, the bound and the
 * reporting receipt are valid and match each other. */
export function validReceipt(
  receipt: unknown, sql: unknown, checker: string, mysql: boolean, bound: AkumaRowBound | undefined,
  reporting: AkumaReportingReceipt | undefined,
): boolean {
  const c = decodeReceipt(receipt);
  if (!c || !bound || typeof sql !== "string") return false;
  const verified = c.org === "verified";
  const injected = c.ls === "injected";
  return c.sql === sha256Hex(sql) && c.rc === (reporting?.contractHash ?? "") && c.tz === reporting?.timezone && c.chk === checker && c.dia === (mysql ? "mysql" : "postgres") &&
    c.cap === bound.cap && c.lim === bound.sqlLimit && c.ls === bound.source &&
    c.pb === Number(bound.probe) && c.pr === Number(bound.probeRequested) &&
    // validRowBound has checked how these values depend on each other, apart
    // from an injected limit and the origin.
    (!injected || c.lim === c.cap + c.pb) &&
    (verified || c.org === "generated" || c.org === "clarified" || c.org === "followup") &&
    verified === (c.q === "") && (injected || verified === (c.ls === "saved"));
}

/** Whether a summary has the members that every version has. */
export function validScopeSummary(value: unknown): value is AkumaScopeSummary {
  if (value === null || typeof value !== "object") return false;
  const summary = value as Record<string, unknown>;
  const { structure, unlisted } = value as { structure?: { repeatedTables?: unknown }; unlisted?: { kinds?: unknown } };
  return Number.isInteger(summary.version) && typeof summary.detail === "string" &&
    typeof summary.complete === "boolean" && typeof summary.text === "string" &&
    ["reads", "filters", "grouping", "units", "sort"].every(name => Array.isArray(summary[name])) &&
    Array.isArray(structure?.repeatedTables) && Array.isArray(unlisted?.kinds);
}

const AGGREGATES: readonly string[] = ["none", "sum", "avg", "min", "max", "other"] satisfies AkumaScopeSummaryUnit["aggregate"][];

/** A copy in which an aggregate that this version does not know is "other". */
export function knownAggregates(summary: AkumaScopeSummary): AkumaScopeSummary {
  return {
    ...summary,
    units: summary.units.map(unit => AGGREGATES.includes(unit?.aggregate) ? unit : { ...unit, aggregate: "other" as const }),
  };
}
