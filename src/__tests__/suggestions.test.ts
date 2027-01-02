import { afterEach, describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import type { AkumaSchemaInventory, AkumaSuggestion, AkumaSuggestionsResponse, AkumaTenantPolicyInput } from "../index";

const undeclared: AkumaSuggestion = {
  reason: "code_filter_undeclared", schema: "public", table: "orders", column: "status", events: 14,
  lastSeenDay: "2026-12-30", action: "declare_meaning", detail: "",
};
const refused: AkumaSuggestion = { ...undeclared, reason: "table_not_allowed", table: "support_notes", column: "", events: 6, action: "review_policy", detail: "no_tenant_column" };
const suggestions: AkumaSuggestionsResponse = {
  sourceId: "s", days: 7, since: "2026-12-25", subjectsSuppressed: false, signals: [undeclared, refused],
  reasonTotals: [{ reason: "model_abstained", events: 3 }], truncated: false,
};
const inventory: AkumaSchemaInventory = {
  sourceId: "s", dialect: "postgres", schemaRevision: 7,
  tables: [{ name: "invoices", servedAs: "public.invoices", columns: ["id", "org_id"] }, { name: "empty", columns: [] }],
};
const base = "https://example.test/v1/akuma/sources/s%25";

function answering(...replies: [number, unknown][]) {
  const fetchMock = vi.fn();
  for (const [status, body] of replies) fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return {
    client: new AkumaClient(new HttpClient({ baseUrl: "https://example.test" })),
    sent: () => fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.body]),
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("listSuggestions", () => {
  it("sends the days that the caller named and returns the reply", async () => {
    const suppressed = { ...suggestions, subjectsSuppressed: true, signals: [], later: 1 };
    const { client, sent } = answering([200, suggestions], [200, suppressed], [200, { ...suggestions, days: 30 }]);
    expect(await client.listSuggestions("s%", { days: 7 })).toEqual(suggestions);
    expect(await client.listSuggestions("s%")).toEqual(suppressed);
    expect((await client.listSuggestions("s%", { days: 30 })).days).toBe(30);
    expect(sent()).toEqual([
      ["GET", `${base}/suggestions?days=7`, undefined], ["GET", `${base}/suggestions`, undefined], ["GET", `${base}/suggestions?days=30`, undefined],
    ]);
  });

  it("refuses an invalid request before it sends one", async () => {
    const { client, sent } = answering();
    for (const days of [0, -1, 31, 1.5, Number.NaN, "7", null]) {
      await expect(client.listSuggestions("s", { days: days as number })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    await expect(client.listSuggestions("s", null as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    for (const id of ["", ".", "..", "s/1", "s?", "s 1"]) {
      await expect(client.listSuggestions(id)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(client.getSchemaInventory(id)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(sent()).toEqual([]);
  });

  it("refuses a malformed reply", async () => {
    const signal = (change: object) => ({ ...suggestions, signals: [{ ...undeclared, ...change }] });
    for (const reply of [
      null, [], { ...suggestions, sourceId: "" }, { ...suggestions, since: null }, { ...suggestions, days: 31 }, { ...suggestions, days: "7" },
      { ...suggestions, subjectsSuppressed: true }, { ...suggestions, subjectsSuppressed: undefined }, { ...suggestions, truncated: 0 },
      { ...suggestions, signals: undefined }, { ...suggestions, signals: [null] }, { ...suggestions, reasonTotals: null },
      { ...suggestions, reasonTotals: [{ reason: "model_abstained", events: 0 }] }, { ...suggestions, reasonTotals: [{ events: 1 }] },
      signal({ events: 0 }), signal({ events: 1.5 }), signal({ reason: " " }), signal({ schema: "" }), signal({ table: undefined }), signal({ column: null }),
      signal({ detail: undefined }), signal({ detail: 1 }), signal({ action: "" }), signal({ lastSeenDay: 1 }),
    ]) {
      const { client } = answering([200, reply]);
      await expect(client.listSuggestions("s"), JSON.stringify(reply)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    const { client } = answering([200, suggestions], [404, { error: "data source not found" }]);
    await expect(client.listSuggestions("s", { days: 1 })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(client.listSuggestions("s")).rejects.toMatchObject({ status: 404 });
  });
});

describe("getSchemaInventory", () => {
  it("returns the names, and a source without a schema is not an error", async () => {
    const none = { sourceId: "s", dialect: "mysql", schemaRevision: 0, tables: [] };
    const { client, sent } = answering([200, inventory], [200, none]);
    expect(await client.getSchemaInventory("s%")).toEqual(inventory);
    expect(await client.getSchemaInventory("s%")).toEqual(none);
    expect(sent()).toEqual([["GET", `${base}/schema-inventory`, undefined], ["GET", `${base}/schema-inventory`, undefined]]);
  });

  it("refuses a malformed reply", async () => {
    const table = (change: object) => ({ ...inventory, tables: [{ ...inventory.tables[0], ...change }] });
    for (const reply of [
      null, { ...inventory, sourceId: 1 }, { ...inventory, dialect: "" }, { ...inventory, schemaRevision: -1 }, { ...inventory, schemaRevision: undefined }, { ...inventory, tables: null },
      { ...inventory, tables: [null] }, table({ name: undefined }), table({ servedAs: null }), table({ servedAs: "" }), table({ columns: null }), table({ columns: ["id", 1] }), table({ columns: [""] }),
    ]) {
      const { client } = answering([200, reply]);
      await expect(client.getSchemaInventory("s"), JSON.stringify(reply)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    const { client } = answering([409, { error: "schema_too_large", code: "schema_too_large" }]);
    await expect(client.getSchemaInventory("s")).rejects.toMatchObject({ status: 409, data: { code: "schema_too_large" } });
  });
});

describe("setSchema with a tenant policy", () => {
  const policy: AkumaTenantPolicyInput = { mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text", allowedTables: ["public.invoices"] };
  const request = { sourceId: "s", dialect: "postgres" as const, tables: [] };

  it("sends the two members exactly when they are set, 0 included", async () => {
    const start = '{"sourceId":"s","dialect":"postgres","tables":[]';
    const { client, sent } = answering([200, { status: "updated" }], [200, { status: "updated", tenantPolicyRevision: 0 }], [200, { status: "updated", tenantPolicyRevision: 12 }]);
    expect((await client.setSchema(request)).tenantPolicyRevision).toBeUndefined();
    expect((await client.setSchema({ ...request, expectedTenantPolicyRevision: 0 })).tenantPolicyRevision).toBe(0);
    expect((await client.setSchema({ ...request, expectedTenantPolicyRevision: 11, tenantPolicy: policy })).tenantPolicyRevision).toBe(12);
    expect(sent().map(([, , body]) => body)).toEqual([
      `${start}}`, `${start},"expectedTenantPolicyRevision":0}`,
      `${start},"expectedTenantPolicyRevision":11,"tenantPolicy":${JSON.stringify(policy)}}`,
    ]);
  });

  it("keeps the live revision of a conflict", async () => {
    const { client } = answering([409, { error: "tenant policy or schema changed during the request; retry", code: "tenant_policy_conflict", currentRevision: 13 }]);
    await expect(client.setSchema({ ...request, expectedTenantPolicyRevision: 12 }))
      .rejects.toMatchObject({ status: 409, data: { code: "tenant_policy_conflict", currentRevision: 13 } });
  });
});
