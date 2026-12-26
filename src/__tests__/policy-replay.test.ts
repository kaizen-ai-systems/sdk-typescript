import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import { followUpFrom, KaizenRateLimitError } from "../index";
import type {
  AkumaInteractiveQueryResponse, AkumaPolicyReplayBundle, AkumaPolicyReplayReport, AkumaPolicyReplayRequest, AkumaPolicyTestCaseInput,
  AkumaReportingContract, AkumaSavedPolicyTestCase, AkumaSavedPolicyTestCaseInput, AkumaTable, AkumaTenantPolicyInput,
} from "../index";

interface Report { name: string; cases: number; baseline: boolean; report: AkumaPolicyReplayReport }

// Written by the server's own reader and evaluator, and shared with the Go and Python SDKs.
const fixture = JSON.parse(readFileSync(new URL("./policy_replay_contract.json", import.meta.url), "utf8")) as {
  sourceRequests: { name: string; valid: boolean; body: unknown }[];
  bundles: { name: string; valid: boolean; body: unknown }[];
  savedCases: { name: string; valid: boolean; body: unknown }[];
  engine: Record<string, string>;
  reports: Report[];
  invalidReports: { name: string; set?: Record<string, unknown>; remove?: string[] }[];
};

const HASH = "a".repeat(64);
const contract: AkumaReportingContract = {
  version: 1,
  tables: { public: { invoices: { requiredFilters: ["deleted_at IS NULL"], columns: {
    status: { enum: { type: "integer", values: { 1: "open", 2: "paid" } } },
    amount_cents: { unit: { unit: "minor", scale: 2, currencyColumn: "currency" } },
  } } } },
  measures: { total: { table: "public.invoices", expression: "SUM(amount_cents)", unit: "amount_cents" } },
};
const policy: AkumaTenantPolicyInput = { mode: "column_scope", tenantColumn: "tenant_id", tenantValueType: "text" };
const own: AkumaPolicyTestCaseInput = {
  id: "own-invoices", sql: "SELECT i.id FROM public.invoices i WHERE i.tenant_id = 'org_test' LIMIT 5",
  tenant: { tenantValue: "org_test" }, expect: { outcome: "verified" },
};

/** Every member of a request, as a caller writes it. */
const everyRequest: AkumaPolicyReplayRequest = {
  target: {
    kind: "candidate",
    policy: {
      ...policy, allowedTables: ["public.invoices", "public.notes", "public.rates"], sharedReferenceTables: ["public.rates"],
      tableScopes: { "public.notes": { tenantColumn: "owner_id" } },
    },
    reportingContract: contract,
  },
  cases: { kind: "inline", items: [
    {
      id: "paid-by-currency", title: "Paid invoices by currency",
      sql: "SELECT i.currency, SUM(i.amount_cents) AS total FROM public.invoices i WHERE i.tenant_id = 'org_test' AND i.deleted_at IS NULL AND i.status = 2 GROUP BY i.currency LIMIT 100",
      tenant: { tenantValue: "org_test" },
      expect: {
        outcome: "verified",
        tenantScope: { mode: "column_ast", scopedTables: 1, sharedReferenceTables: 0, rlsArmed: false, checker: "sql_parser_pg" },
        reporting: { checker: "reporting_ast_pg", rules: { requiredFilters: 1, enumColumns: 1, unitColumns: 1, measures: [] } },
        columnMetadata: [{ name: "total", table: "public.invoices", column: "amount_cents", aggregate: "sum",
          unit: { unit: "minor", scale: 2, currencyOutput: "currency" } }],
        rowBound: { cap: 1000, sqlLimit: 100, source: "saved", probe: false, probeRequested: false },
        scopeSummary: {
          detail: "full", complete: true, tenant: { state: "all_scoped", rls: false },
          reads: [{ table: "public.invoices", role: "tenant_column", instances: 1 }],
          filters: [{ kind: "enum", polarity: "include", appliesTo: "all_rows", table: "public.invoices", column: "status", values: [{ code: "2", label: "paid" }] }],
          grouping: [{ table: "public.invoices", column: "currency" }],
          units: [{ position: 2, unit: "minor", aggregate: "sum", currencyPosition: 1 }],
          limit: { rows: 100, sqlLimit: 100, source: "saved", probe: false, offset: 0 },
        },
      },
    },
    {
      id: "every-other-member", sql: "SELECT i.id FROM public.invoices i WHERE i.tenant_id = 'org_test' AND i.deleted_at IS NULL LIMIT 5001",
      tenant: { tenantValue: "org_test" }, maxRows: 5000, rowProbe: true, exportMaxRows: 10000, timezone: "America/Chicago",
      expect: {
        outcome: "verified",
        reporting: { timezone: "America/Chicago", contractHash: HASH, rules: { measures: ["total"] } },
        columnMetadata: [{ index: 0, measure: "total", enum: { type: "integer", values: { 2: "paid" } }, unit: { currencyColumn: "currency", currency: "USD" } }],
        rowBound: { offset: 10 },
        scopeSummary: {
          timezone: "America/Chicago", reads: [], grouping: [{ tenantSchema: true, bucket: "month", calculated: true }],
          units: [{ position: 1, currency: "USD" }],
          filters: [
            { tenantSchema: true, operator: "=", values: [{ type: "text", literal: "x", suppressed: false }] },
            { kind: "period", period: { name: "last", count: 3, unit: "month", andLater: false } },
            { kind: "required", test: "is_null", expression: "status <> 3", excludesEmpty: false },
          ],
        },
      },
    },
    { id: "no-tenant-filter", sql: "SELECT i.id FROM public.invoices i LIMIT 5", tenant: { tenantValue: "org_test" },
      expect: { outcome: "abstained", code: "tenant_scope_unproven", reason: "missing_tenant_filter" } },
    { id: "another-tenant", sql: "SELECT i.id FROM public.invoices i WHERE i.tenant_id = 'org_other' LIMIT 5", tenant: { tenantValue: "org_test" },
      expect: { outcome: "not_verified" } },
  ] },
  baseline: "live",
  detail: "full",
};

const tables: AkumaTable[] = [
  {
    name: "public.invoices",
    columns: [
      { name: "id", type: "bigint", facts: { notNull: true, typeKind: "base" } },
      { name: "tenant_id", type: "text", facts: { notNull: true, typeKind: "base", collation: "C", collationDeterministic: true } },
      { name: "deleted_at", type: "timestamptz", nullable: true },
    ],
    primaryKey: ["id"], uniqueKeys: [["tenant_id", "id"]],
    foreignKeys: [{ columns: ["tenant_id"], refTable: "public.tenants", refColumns: ["id"] }],
    facts: { ancestors: [], ordinaryChildren: false, partitionDescendants: [], partitionDescendantsComplete: true, keyGaps: [] },
  },
  {
    name: "public.tenants", columns: [{ name: "id", type: "text" }],
    facts: { ancestors: ["public.accounts"], ordinaryChildren: true, partitionDescendants: ["public.tenants_eu"], partitionDescendantsComplete: false, keyGaps: ["column_grants"] },
  },
];
const everyBundle: AkumaPolicyReplayBundle = {
  dialect: "postgres", schema: { keyEvidence: 1, tables }, policy, reportingContract: contract, cases: [own],
  pin: { schemaDigest: HASH, policyDigest: HASH, contractHash: HASH }, detail: "full",
};

const live: AkumaPolicyReplayRequest = { target: { kind: "live" }, cases: { kind: "inline", items: [own] } };
const bundle: AkumaPolicyReplayBundle = { dialect: "postgres", schema: { tables }, policy, cases: [own] };

const client = (reply: unknown) => {
  const calls = { get: vi.fn().mockResolvedValue(reply), post: vi.fn().mockResolvedValue(reply) };
  return { ...calls, kai: new AkumaClient(calls as unknown as HttpClient) };
};
/** What was sent, as the server reads it. */
const sent = (post: ReturnType<typeof vi.fn>) => JSON.parse(JSON.stringify(post.mock.calls[0][1])) as Record<string, unknown>;
const named = (name: string) => fixture.reports.find((entry) => entry.name === name) as Report;

function edited({ set = {}, remove = [] }: { set?: Record<string, unknown>; remove?: string[] }): unknown {
  const root = structuredClone(fixture.reports[0].report) as unknown as Record<string, unknown>;
  const change = (path: string, apply: (node: Record<string, unknown>, key: string) => void) => {
    const keys = path.slice(1).split("/");
    const last = keys.pop() as string;
    apply(keys.reduce((node, key) => node[key] as Record<string, unknown>, root), last);
  };
  for (const path of remove) change(path, (node, key) => { if (Array.isArray(node)) node.splice(Number(key), 1); else delete node[key]; });
  for (const [path, value] of Object.entries(set)) change(path, (node, key) => { node[key] = value; });
  return root;
}

/** A request that a report of the fixture answers. Only saved checks can be none. */
function asking({ cases, baseline, report }: Report): AkumaPolicyReplayRequest {
  return { target: { kind: "live" }, cases: cases === 0 ? { kind: "saved" } : { kind: "inline", items: Array.from({ length: cases }, () => own) },
    ...(baseline && { baseline: "live" as const }), detail: report.detail };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("policy replay", () => {
  it("sends every member as the server reads it", async () => {
    const full = named("regressed, in full");
    const source = client(full.report);
    await source.kai.replayPolicy("source-1", everyRequest);
    expect(source.post.mock.calls[0][0]).toBe("/v1/akuma/sources/source-1/policy-replay");
    expect(sent(source.post)).toEqual(fixture.sourceRequests[0].body);

    const stateless = client(named("failed, in full").report);
    await stateless.kai.evaluatePolicyReplay(everyBundle);
    expect(stateless.post.mock.calls[0][0]).toBe("/v1/akuma/policy-replay/evaluate");
    expect(sent(stateless.post)).toEqual(fixture.bundles[0].body);
  });

  it("tells an omitted contract from none", async () => {
    const report = named("failed, in full").report;
    for (const [given, want] of [[{}, undefined], [{ reportingContract: undefined }, undefined], [{ reportingContract: null }, null], [{ reportingContract: contract }, contract]] as const) {
      const source = client(report);
      await source.kai.replayPolicy("s", { ...live, target: { kind: "candidate", policy, ...given }, detail: "full" });
      const target = sent(source.post).target as Record<string, unknown>;
      expect(["reportingContract" in target, target.reportingContract]).toEqual([want !== undefined, want]);
      const stateless = client(report);
      await stateless.kai.evaluatePolicyReplay({ ...bundle, ...given, detail: "full" });
      const body = sent(stateless.post);
      expect(["reportingContract" in body, body.reportingContract]).toEqual([want !== undefined, want]);
    }
  });

  it("sends a stored policy without its revision and a schema without its texts", async () => {
    const { kai, post } = client(named("failed, in full").report);
    const stored = { ...policy, sourceId: "s", revision: 3, updatedAt: "2027-01-12T18:04:11Z" };
    const described = tables.map((table) => ({ ...table, description: "PRIVATE", columns: table.columns.map((column) => ({ ...column, description: "PRIVATE", examples: ["PRIVATE"] })) }));
    await kai.evaluatePolicyReplay({ ...bundle, policy: stored, schema: { tables: described }, detail: "full" });
    expect(sent(post)).toEqual({ dialect: "postgres", schema: { tables }, policy, cases: [own], detail: "full" });
  });

  it.each(fixture.reports)("reads a report: $name", async (entry) => {
    const { kai } = client(entry.report);
    expect(await kai.replayPolicy("s", asking(entry))).toEqual(entry.report);
  });

  it("reads members and values that a later server adds", async () => {
    const report = edited({ set: { "/summary/state": "paused", "/cases/0/verdict": "skipped", "/cases/0/classification": "new", "/later": { a: 1 } } });
    expect(await client(report).kai.replayPolicy("s", asking(fixture.reports[0]))).toEqual(report);
  });

  it.each(fixture.invalidReports)("refuses a report: $name", async (edit) => {
    const { kai } = client(edited(edit));
    await expect(kai.replayPolicy("s", asking(fixture.reports[0]))).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("sends what names a stored policy and the saved checks", async () => {
    const targets: AkumaPolicyReplayRequest["target"][] = [
      { kind: "draft", draftId: "d1" }, { kind: "draft", draftId: "d1", draftVersion: 4 }, { kind: "revision", policyRevision: 3 },
      { kind: "restore_preview", policyRevision: 3 }, { kind: "restore_preview", policyRevision: 3, clearTableScopes: false }, { kind: "restore_preview", policyRevision: 3, clearTableScopes: true },
    ];
    const known = fixture.sourceRequests.filter(({ valid }) => valid).map(({ body }) => JSON.stringify((body as AkumaPolicyReplayRequest).target));
    for (const target of targets) {
      const { kai, post } = client(named("passed").report);
      await kai.replayPolicy("s", { target, cases: { kind: "saved" } });
      expect(sent(post)).toEqual({ target, cases: { kind: "saved" } });
      expect(new Set(known.map((body) => (JSON.parse(body) as { kind: string }).kind))).toContain(target.kind);
    }
  });

  it("takes as many saved checks as there are", async () => {
    const saved: AkumaPolicyReplayRequest = { target: { kind: "live" }, cases: { kind: "saved" } };
    const { report } = named("passed");
    expect(await client(report).kai.replayPolicy("s", saved)).toEqual(report);
    expect((await client(named("empty").report).kai.replayPolicy("s", saved)).summary.state).toBe("empty");
    // None that ran is none that passed.
    const passed = structuredClone(named("empty").report);
    passed.summary.state = "passed";
    await expect(client(passed).kai.replayPolicy("s", saved)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    // Inline checks are counted.
    await expect(client(named("empty").report).kai.replayPolicy("s", live)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("refuses a report of another request", async () => {
    const [passed] = fixture.reports;
    const ask = asking(passed);
    for (const request of [{ ...ask, baseline: "live" as const }, { ...ask, detail: "full" as const }, { ...ask, cases: live.cases }]) {
      await expect(client(passed.report).kai.replayPolicy("s", request)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    await expect(client(named("passed with a baseline").report).kai.evaluatePolicyReplay({ ...bundle, cases: [own, own] }))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    for (const reply of [null, [], "passed", undefined]) {
      await expect(client(reply).kai.replayPolicy("s", ask)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("refuses a request that it cannot send", async () => {
    const { kai, post } = client(fixture.reports[0].report);
    const many = Array.from({ length: 201 }, () => own);
    const requests: unknown[] = [
      undefined, null, [], {}, { ...live, target: undefined }, { ...live, target: { kind: "live", policy } }, { ...live, target: { kind: "version", policyRevision: 3 } },
      ...[undefined, null, "", " ", 3].map((draftId) => ({ ...live, target: { kind: "draft", draftId } })),
      ...[null, "3", 0, -1, 1.5, 2 ** 53, NaN].flatMap((number) => [
        { ...live, target: { kind: "draft", draftId: "d1", draftVersion: number } }, { ...live, target: { kind: "revision", policyRevision: number } },
        { ...live, target: { kind: "restore_preview", policyRevision: number } }, { ...live, target: { kind: "restore_preview", policyRevision: 3, clearTableScopes: number } },
      ]),
      { ...live, target: { kind: "revision" } }, { ...live, target: { kind: "restore_preview" } },
      { ...live, target: { kind: "candidate" } }, { ...live, target: { kind: "candidate", policy: { mode: "none" } } },
      { ...live, target: { kind: "candidate", policy, reportingContract: "none" } },
      { ...live, cases: undefined }, { ...live, cases: { kind: "stored" } }, { ...live, cases: { kind: "inline" } }, { ...live, cases: { kind: "inline", items: [] } },
      { ...live, cases: { kind: "inline", items: many } }, { ...live, cases: { kind: "inline", items: [own, null] } },
      { ...live, cases: { kind: "inline", items: new Array(1) } }, { ...live, baseline: null }, { ...live, detail: "everything" },
    ];
    for (const request of requests) {
      await expect(kai.replayPolicy("s", request as AkumaPolicyReplayRequest)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    const bundles: unknown[] = [
      undefined, null, {}, { ...bundle, dialect: undefined }, { ...bundle, schema: undefined }, { ...bundle, schema: {} },
      { ...bundle, schema: { tables: [null] } }, { ...bundle, schema: { tables: [{ name: "t" }] } }, { ...bundle, schema: { tables: [{ name: "t", columns: [null] }] } },
      { ...bundle, policy: undefined }, { ...bundle, reportingContract: [] }, { ...bundle, cases: [] }, { ...bundle, cases: many }, { ...bundle, pin: HASH }, { ...bundle, detail: null },
    ];
    for (const request of bundles) {
      await expect(kai.evaluatePolicyReplay(request as AkumaPolicyReplayBundle)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    for (const id of ["", " ", ".", "..", "a/b", "a?b"]) {
      await expect(kai.replayPolicy(id, live)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(post).not.toHaveBeenCalled();
  });

  it("refuses a member that it would have to leave out", async () => {
    const { kai, post } = client(fixture.reports[0].report);
    const candidate = { kind: "candidate", policy };
    const requests: unknown[] = [
      ...["Live", "unknown", "candidate", "", true, { kind: "live" }].map((baseline) => ({ ...live, baseline })),
      ...["sourceId", "name", "version", "pin", "base_line"].map((name) => ({ ...live, [name]: "x" })),
      ...["draftId", "policyRevision", "baseline", "contract"].map((name) => ({ ...live, target: { ...candidate, [name]: 3 } })),
      { ...live, target: { kind: "live", reportingContract: null } }, { ...live, cases: { ...live.cases, suite: "x" } },
      { ...live, cases: { kind: "saved", items: [own] } }, { ...live, cases: { kind: "saved", items: [] } }, { ...live, cases: { kind: "saved", caseKey: "x" } },
      ...["policy", "policyRevision", "reportingContract", "clearTableScopes"].map((name) => ({ ...live, target: { kind: "draft", draftId: "d1", [name]: 3 } })),
      ...["policy", "draftId", "draftVersion", "reportingContract", "clearTableScopes"].map((name) => ({ ...live, target: { kind: "revision", policyRevision: 3, [name]: 3 } })),
      ...["policy", "draftId", "draftVersion", "reportingContract"].map((name) => ({ ...live, target: { kind: "restore_preview", policyRevision: 3, [name]: 3 } })),
    ];
    for (const request of requests) {
      await expect(kai.replayPolicy("s", request as AkumaPolicyReplayRequest), JSON.stringify(request)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    const [table] = tables;
    const [column] = table.columns;
    const bundles: unknown[] = [
      // A bundle has no stored policy to compare with, so no baseline is right.
      ...["live", "unknown", null].map((baseline) => ({ ...bundle, baseline })),
      ...["sourceId", "name", "version", "target"].map((name) => ({ ...bundle, [name]: "x" })),
      ...["sourceId", "name", "version", "dialect", "description"].map((name) => ({ ...bundle, schema: { tables, [name]: "x" } })),
      { ...bundle, schema: { tables: [{ ...table, uniqueKey: [["id"]] }] } },
      { ...bundle, schema: { tables: [{ ...table, columns: [{ ...column, notNull: true }] }] } },
      { ...bundle, pin: { schema: HASH } },
    ];
    for (const request of bundles) {
      await expect(kai.evaluatePolicyReplay(request as AkumaPolicyReplayBundle), JSON.stringify(request)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(post).not.toHaveBeenCalled();

    // A member without a value is none.
    await kai.replayPolicy("s", { ...asking(fixture.reports[0]), baseline: undefined, sourceId: undefined } as AkumaPolicyReplayRequest);
    expect(Object.keys(sent(post)).sort()).toEqual(["cases", "detail", "target"]);
  });

  it("reads the engine", async () => {
    const { kai, get } = client(fixture.engine);
    expect(await kai.getPolicyReplayEngine()).toEqual(fixture.engine);
    expect(get.mock.calls).toEqual([["/v1/akuma/policy-replay/engine"]]);
    for (const reply of [null, {}, { ...fixture.engine, version: "" }, { ...fixture.engine, conformanceDigest: "b6b8" }]) {
      await expect(client(reply).kai.getPolicyReplayEngine()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("gives the problems and the retry time of a refusal", async () => {
    const answer = (status: number, body: unknown, headers = {}) =>
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } })));
    const kai = new AkumaClient(new HttpClient({ apiKey: "test-key", baseUrl: "https://api.example.test" }));
    const problems = [{ path: "/cases/items/0/sql", code: "invalid_value" }];
    answer(400, { error: "invalid", code: "policy_test_case_invalid", problems });
    await expect(kai.replayPolicy("s", live)).rejects.toMatchObject({ status: 400, data: { code: "policy_test_case_invalid", problems } });
    answer(429, { error: "running", code: "replay_already_running" }, { "Retry-After": "5" });
    const running = await kai.replayPolicy("s", live).catch((error: unknown) => error);
    expect(running).toBeInstanceOf(KaizenRateLimitError);
    expect(running).toMatchObject({ status: 429, retryAfter: 5, data: { code: "replay_already_running" } });
    answer(503, { error: "busy", code: "replay_overloaded" }, { "Retry-After": "5" });
    await expect(kai.evaluatePolicyReplay(bundle)).rejects.toMatchObject({ status: 503, data: { code: "replay_overloaded" } });
  });

  it.each(fixture.reports)("is no reply that runs: $name", async ({ report }) => {
    const reply = report as unknown as AkumaInteractiveQueryResponse;
    const connect = vi.fn();
    const { kai } = client(report);
    const options = { tenantId: "org_test" };
    await expect(kai.executeVerified(reply, { connect }, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(kai.executeVerifiedResult(reply, { connect }, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const onRows = vi.fn();
    await expect(kai.executeVerifiedStream(reply, { connect } as never, options, onRows)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect([connect.mock.calls, onRows.mock.calls]).toEqual([[], []]);
    await expect(kai.verifyTenantSql({ sql: "SELECT 1", dialect: "postgres" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(() => followUpFrom(reply, "And last month?")).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });
});

const everySaved: AkumaSavedPolicyTestCaseInput = {
  caseKey: "paid-by-currency", title: "Paid invoices by currency", origin: "simulator", sql: own.sql, tenant: own.tenant, testDataAttested: true,
  maxRows: 5000, rowProbe: true, exportMaxRows: 10000, timezone: "America/Chicago", expect: { outcome: "verified" }, enabled: false,
};
const plainSaved: AkumaSavedPolicyTestCaseInput = {
  caseKey: "own", origin: "manual", sql: "SELECT 1 LIMIT 1", tenant: { tenantSchema: "org_42" }, testDataAttested: true, expect: { outcome: "not_verified" },
};
/** A check as the server answers a request to save it. */
const savedReply = (input: unknown, change: Record<string, unknown> = {}) => ({
  title: "", rowProbe: false, enabled: true, capturedPolicyRevision: null, capturedEngine: null, ...(input as object),
  id: "c1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", ...change,
});

/** A client of the real transport, and every request that reached it. */
function recorded(status: number, ...replies: unknown[]) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    requests.push({ method: init.method ?? "GET", path: pathname + search, ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
    const reply = replies.shift();
    return new Response(status === 204 ? null : JSON.stringify(reply), { status, headers: { "Content-Type": "application/json" } });
  }));
  return { requests, kai: new AkumaClient(new HttpClient({ apiKey: "test-key", baseUrl: "https://api.example.test" })) };
}

describe("saved policy test cases", () => {
  const base = "/v1/akuma/sources/s%25/policy-test-cases";

  it("saves, reads, replaces and lists", async () => {
    const every = fixture.savedCases[0].body as AkumaSavedPolicyTestCaseInput;
    const reply = savedReply(every, { capturedPolicyRevision: 7, capturedEngine: "1" }) as AkumaSavedPolicyTestCase;
    const { kai, requests } = recorded(200, reply, reply, reply, { cases: [reply] }, { cases: [] });
    expect(await kai.savePolicyTestCase("s%", every)).toEqual(reply);
    expect(await kai.updatePolicyTestCase("s%", "c%1", every)).toEqual(reply);
    expect(await kai.getPolicyTestCase("s%", "c%1")).toEqual(reply);
    expect(await kai.listPolicyTestCases("s%")).toEqual([reply]);
    expect(await kai.listPolicyTestCases("s%")).toEqual([]);
    expect(requests).toEqual([
      { method: "POST", path: base, body: every }, { method: "PUT", path: `${base}/c%251`, body: every },
      { method: "GET", path: `${base}/c%251` }, { method: "GET", path: base }, { method: "GET", path: base },
    ]);
  });

  it("sends only what is set", async () => {
    const { kai, requests } = recorded(200, savedReply(plainSaved), savedReply(plainSaved), savedReply(everySaved));
    const { caseKey, ...unnamed } = plainSaved;
    expect(await kai.savePolicyTestCase("s", { ...plainSaved, title: undefined, enabled: undefined })).toMatchObject({ caseKey, enabled: true, capturedPolicyRevision: null, capturedEngine: null });
    await kai.updatePolicyTestCase("s", "c1", unnamed);
    await kai.savePolicyTestCase("s", everySaved);
    expect(requests.map(({ body }) => body)).toEqual([plainSaved, unnamed, everySaved]);
  });

  it("deletes one, or all of them", async () => {
    const { kai, requests } = recorded(204);
    await kai.deletePolicyTestCase("s", "c1");
    await kai.deleteAllPolicyTestCases("s");
    expect(requests).toEqual([
      { method: "DELETE", path: "/v1/akuma/sources/s/policy-test-cases/c1" }, { method: "DELETE", path: "/v1/akuma/sources/s/policy-test-cases?confirm=all" },
    ]);
  });

  it("refuses what it cannot send", async () => {
    const { kai, requests } = recorded(200);
    const refused = { code: "INVALID_REQUEST" };
    const inputs: unknown[] = [
      undefined, null, [], {}, ...[false, undefined, null, 1, "true"].map((testDataAttested) => ({ ...plainSaved, testDataAttested })),
      ...["", " ", null, 3].flatMap((value) => ["caseKey", "origin", "sql"].map((name) => ({ ...plainSaved, [name]: value }))),
      ...[undefined, null, {}, { tenantValue: "a", tenantSchema: "b" }, { tenantValue: "" }, { tenantId: "a" }, { tenantValue: "a", extra: 1 }].map((tenant) => ({ ...plainSaved, tenant })),
      ...[undefined, null, {}, { outcome: "" }].map((expect) => ({ ...plainSaved, expect })),
      // It has no place for a question or for an answer.
      ...["prompt", "question", "description", "result", "rows", "answers", "id"].map((name) => ({ ...plainSaved, [name]: "x" })),
    ];
    for (const input of inputs) {
      await expect(kai.savePolicyTestCase("s", input as AkumaSavedPolicyTestCaseInput), JSON.stringify(input)).rejects.toMatchObject(refused);
      await expect(kai.updatePolicyTestCase("s", "c1", input as AkumaSavedPolicyTestCaseInput), JSON.stringify(input)).rejects.toMatchObject(refused);
    }
    await expect(kai.savePolicyTestCase("s", { ...plainSaved, caseKey: undefined } as unknown as AkumaSavedPolicyTestCaseInput)).rejects.toMatchObject(refused);
    for (const id of ["", " ", ".", "..", "a/b", "a?b", "a#b", undefined as unknown as string]) {
      const calls = [
        // An empty id must not become the route that deletes them all.
        () => kai.deletePolicyTestCase("s", id), () => kai.getPolicyTestCase("s", id), () => kai.updatePolicyTestCase("s", id, plainSaved),
        () => kai.listPolicyTestCases(id), () => kai.savePolicyTestCase(id, plainSaved), () => kai.getPolicyTestCase(id, "c1"),
        () => kai.updatePolicyTestCase(id, "c1", plainSaved), () => kai.deletePolicyTestCase(id, "c1"), () => kai.deleteAllPolicyTestCases(id),
      ];
      for (const call of calls) await expect(call(), `${id} ${call}`).rejects.toMatchObject(refused);
    }
    expect(requests).toEqual([]);
  });

  it("refuses a reply that is no saved check", async () => {
    const members = ["id", "caseKey", "title", "origin", "sql", "tenant", "testDataAttested", "rowProbe", "expect", "enabled", "capturedPolicyRevision", "capturedEngine", "createdAt", "updatedAt"];
    const replies: unknown[] = [
      null, [], {}, ...members.map((name) => savedReply(everySaved, { [name]: undefined })),
      ...[{ testDataAttested: false }, { tenant: { tenantValue: "a", tenantSchema: "b" } }, { title: null }, { enabled: "true" }, { capturedPolicyRevision: 0 }, { capturedEngine: "" }]
        .map((change) => savedReply(everySaved, change)),
    ];
    for (const reply of replies) {
      await expect(client(reply).kai.getPolicyTestCase("s", "c1"), JSON.stringify(reply)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      await expect(client({ cases: [savedReply(plainSaved), reply] }).kai.listPolicyTestCases("s"), JSON.stringify(reply)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    for (const reply of [null, [], {}, { cases: null }, { cases: {} }]) {
      await expect(client(reply).kai.listPolicyTestCases("s")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    // A member that a later server adds is no reason to refuse.
    const later = savedReply(everySaved, { later: 1 });
    expect(await client(later).kai.getPolicyTestCase("s", "c1")).toEqual(later);
  });

  it("keeps what the server said about a refusal", async () => {
    for (const [status, data] of [[409, { error: "full", code: "policy_test_suite_full" }], [400, { error: "invalid", code: "policy_test_case_invalid", problems: [{ path: "/sql", code: "too_long" }] }]] as const) {
      const { kai, requests } = recorded(status, data);
      await expect(kai.savePolicyTestCase("s", plainSaved)).rejects.toMatchObject({ status, data });
      expect(requests).toHaveLength(1);
    }
  });
});
