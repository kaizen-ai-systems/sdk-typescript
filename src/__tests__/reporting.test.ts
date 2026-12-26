import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import { AKUMA_CODE_JOIN_FANOUT_UNPROVEN } from "../index";
import type { AkumaInteractiveQueryResponse, AkumaPgClientLike, AkumaReportingContract } from "../index";

interface Case { name: string; set?: Record<string, unknown>; remove?: string[] }

// Shared with the Go and Python SDKs and the MCP server.
const fixture = JSON.parse(readFileSync(new URL("./reporting_contract.json", import.meta.url), "utf8")) as {
  contracts: { dialect: "postgres" | "mysql"; contractHash: string; contract: AkumaReportingContract }[];
  reply: AkumaInteractiveQueryResponse;
  valid: Case[];
  zoned: Case[];
  invalid: Case[];
};

/** The fixture's reply after an edit. `remove` runs first. */
function replyFor({ set = {}, remove = [] }: Partial<Case>): AkumaInteractiveQueryResponse {
  const root = structuredClone(fixture.reply);
  const parent = (path: string): [Record<string, unknown>, string] => {
    const keys = path.slice(1).split("/");
    const last = keys.pop() as string;
    return [keys.reduce((node, key) => node[key] as Record<string, unknown>, root as unknown as Record<string, unknown>), last];
  };
  for (const path of remove) {
    const [node, key] = parent(path);
    delete node[key];
  }
  for (const [path, value] of Object.entries(set)) {
    const [node, key] = parent(path);
    node[key] = value;
  }
  return root;
}

const [first, , another] = fixture.contracts;
const ask = (body: unknown) =>
  new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient).queryInteractive({ dialect: "postgres", prompt: "Revenue?" });
const runner = () => {
  const query = vi.fn(async (text: string, values?: unknown[]) =>
    ({ rows: [text.includes("'TimeZone'") ? { set_config: values?.[0] } : { total: 1 }] as never[] }));
  const connect = vi.fn(async () => ({ query, release: vi.fn() }));
  return { connect, query, pool: { connect } };
};
const options = { tenantId: "a", rlsSetting: "app.tenant" };
const kai = new AkumaClient(undefined as unknown as HttpClient);

describe("reporting contracts", () => {
  it("parses the receipt and the column metadata", async () => {
    const reply = await ask(fixture.reply);
    expect(reply).toMatchObject(fixture.reply);
    expect(reply.reporting?.contractHash).toBe(first.contractHash);
    expect(reply.columnMetadata?.[2].unit?.currencyOutput).toBe("currency");
    const abstained = { status: "abstained", code: "reporting_contract_unproven" };
    expect(await ask(abstained)).toMatchObject(abstained);
  });

  it("parses an unanswered total and refuses it on a completed query", async () => {
    expect(AKUMA_CODE_JOIN_FANOUT_UNPROVEN).toBe("join_fanout_unproven");
    const abstained = { status: "abstained", code: "join_fanout_unproven" };
    const reply = await ask(abstained);
    expect(reply).toMatchObject(abstained);
    expect([reply.result, reply.tenantScope, reply.reporting]).toEqual([undefined, undefined, undefined]);
    for (const body of [
      { ...fixture.reply, code: "join_fanout_unproven" },
      { status: "completed", code: "join_fanout_unproven", result: { sql: "SELECT 1" } },
    ]) {
      await expect(ask(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      const { connect, pool } = runner();
      await expect(kai.executeVerified(body as never, pool, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(connect).not.toHaveBeenCalled();
    }
  });

  it.each(fixture.valid)("accepts: $name", async (tc) => {
    const body = replyFor(tc);
    expect(await ask(body)).toMatchObject(body);
    if (tc.name === "MySQL") return;
    expect(await kai.executeVerified(body, runner().pool, options)).toEqual([{ total: 1 }]);
  });

  it.each(fixture.zoned)("accepts: $name", async (tc) => {
    const body = replyFor(tc);
    const timezone = tc.set?.["/reporting/timezone"] as string;
    expect(await ask(body)).toMatchObject(body);
    const { query, pool } = runner();
    expect(await kai.executeVerified(body, pool, { ...options, expectedTimezone: timezone })).toEqual([{ total: 1 }]);
    expect(query.mock.calls[2]).toEqual(["SELECT pg_catalog.set_config('TimeZone', $1, true)", [timezone]]);
  });

  it.each(fixture.invalid)("refuses in a response and before any database call: $name", async (tc) => {
    await expect(ask(replyFor(tc))).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    const { connect, pool } = runner();
    await expect(kai.executeVerified(replyFor(tc), pool, options)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(connect).not.toHaveBeenCalled();
  });

  it("runs only the contract that the caller expects", async () => {
    const plain = replyFor({ remove: ["/reporting", "/columnMetadata"] });
    for (const [reply, expected] of [[fixture.reply, first.contractHash], [plain, undefined]] as const) {
      expect(await kai.executeVerified(reply, runner().pool, { ...options, expectedReportingContractHash: expected })).toEqual([{ total: 1 }]);
    }
    for (const [reply, expected] of [[fixture.reply, another.contractHash], [fixture.reply, first.contractHash.toUpperCase()],
      [fixture.reply, ""], [plain, first.contractHash]] as const) {
      const { connect, pool } = runner();
      await expect(kai.executeVerified(reply, pool, { ...options, expectedReportingContractHash: expected }))
        .rejects.toMatchObject({ code: "REPORTING_CONTRACT_MISMATCH" });
      expect(connect).not.toHaveBeenCalled();
    }
  });

  // Vitest does not check types. `npm test` runs tsc first, which does.
  it("still returns rows", () => {
    const run = (client: AkumaPgClientLike) => kai.executeVerified(fixture.reply, client, options);
    expectTypeOf(run).returns.toEqualTypeOf<Promise<Record<string, unknown>[]>>();
    const typed = (client: AkumaPgClientLike) => kai.executeVerified<{ total: number }>(fixture.reply, client, options);
    expectTypeOf(typed).returns.toEqualTypeOf<Promise<{ total: number }[]>>();
  });

  const now = "2026-01-02T00:00:00Z";
  const view = ({ dialect, contractHash, contract }: (typeof fixture.contracts)[number]) => ({
    sourceId: "s", dialect, formatVersion: 1, contractRevision: 7, contractHash, contract,
    warnings: [{ path: "/measures/m_1", code: "integer_division" }], createdAt: now, updatedAt: now,
  });

  it.each(fixture.contracts)("reads, stores, validates and deletes a $dialect contract", async (vector) => {
    const { contract, contractHash } = vector;
    const stored = view(vector);
    const validation = { valid: true, contractHash, contract, warnings: [] };
    const fetchMock = vi.fn();
    for (const body of [stored, { ...stored, unchanged: false }, { ...stored, unchanged: true }, validation]) {
      fetchMock.mockResolvedValueOnce(Response.json(body));
    }
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new AkumaClient(new HttpClient({ baseUrl: "https://example.test" }));
      expect(await client.getReportingContract("s%")).toEqual(stored);
      expect(await client.setReportingContract("s%", contract)).toEqual({ ...stored, unchanged: false });
      expect(await client.setReportingContract("s%", contract, { expectedRevision: 0 })).toEqual({ ...stored, unchanged: true });
      expect(await client.validateReportingContract("s%", contract)).toEqual(validation);
      await expect(client.deleteReportingContract("s%")).resolves.toBeUndefined();
      const url = "https://example.test/v1/akuma/sources/s%25/reporting-contract";
      expect(fetchMock.mock.calls.map(([target, init]) => [init.method, target, init.body && JSON.parse(init.body)])).toEqual([
        ["GET", url, undefined], ["PUT", url, { contract }], ["PUT", url, { contract, expectedRevision: 0 }],
        ["POST", url + "/validate", { contract }], ["DELETE", url, undefined],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the problems of a refused contract", async () => {
    const body = { error: "invalid reporting contract", code: "reporting_contract_invalid", problems: [{ path: "/tables", code: "empty_contract" }] };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status: 400 })));
    try {
      const client = new AkumaClient(new HttpClient({ baseUrl: "https://example.test" }));
      await expect(client.setReportingContract("s", first.contract)).rejects.toMatchObject({ status: 400, data: body });
      await expect(client.validateReportingContract("s", first.contract)).rejects.toMatchObject({ status: 400, data: body });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses invalid requests before sending them", async () => {
    const send = vi.fn();
    const client = new AkumaClient({ get: send, post: send, request: send, deleteNoContent: send } as unknown as HttpClient);
    for (const call of [
      () => client.getReportingContract("s/1"), () => client.deleteReportingContract(""),
      () => client.setReportingContract("s", null as unknown as AkumaReportingContract),
      () => client.setReportingContract("s", first.contract, { expectedRevision: -1 }),
      () => client.setReportingContract("s", first.contract, { expectedRevision: 1.5 }),
      () => client.validateReportingContract("s", [] as unknown as AkumaReportingContract),
    ]) await expect(call()).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses invalid responses", async () => {
    const stored = view(first);
    for (const change of [{ sourceId: "" }, { dialect: "snowflake" }, { formatVersion: 2 }, { contractRevision: 0 }, { contractHash: "A".repeat(64) },
      { contract: null }, { contract: { version: 2, tables: {} } }, { contract: { version: 1 } }, { warnings: null }, { warnings: [{ path: "/" }] },
      { updatedAt: " " }, { unchanged: null }]) {
      const client = new AkumaClient({ get: vi.fn().mockResolvedValue({ ...stored, ...change }) } as unknown as HttpClient);
      await expect(client.getReportingContract("s"), JSON.stringify(change)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    const validation = { valid: true, contractHash: first.contractHash, contract: first.contract, warnings: [] };
    for (const change of [{ valid: false }, { contractHash: "" }, { contract: {} }, { warnings: {} }]) {
      const client = new AkumaClient({ post: vi.fn().mockResolvedValue({ ...validation, ...change }) } as unknown as HttpClient);
      await expect(client.validateReportingContract("s", first.contract), JSON.stringify(change)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });
});
