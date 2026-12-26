import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import type { AkumaSchemaRequest, AkumaTableScope, AkumaTenantPolicyInput } from "../index";

const input: AkumaTenantPolicyInput = {
  mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text", allowedTables: ["app.ledger", "app.orders"],
};
const scopes: Record<string, AkumaTableScope> = { "app.ledger": { tenantColumn: "owner_id" } };
const stored = {
  ...input, rlsSessionSetting: null, tenantSchemaPrefix: null, sharedReferenceTables: [], sharedReferenceSchemas: [],
};
const policy = { ...stored, sourceId: "s", policyRevision: 2, createdAt: "2026-01-01", updatedAt: "2026-01-02" };
const scoped = {
  ...policy, tableScopes: scopes,
  warnings: [{ table: "app.ledger", code: "table_scope_stale", problem: "table_scope_column_missing" }, { code: "contract_rebind" }],
};
const validation = {
  valid: true,
  policy: { ...stored, tableScopes: scopes },
  resolution: [
    { table: "app.ledger", kind: "tenant_column", column: "owner_id", depth: 0, evidence: ["inheritance_isolated", "ownership_column"] },
    { table: "app.orders", kind: "tenant_column", column: "org_id", depth: 0, evidence: [] },
  ],
  warnings: [],
};

function answering(...bodies: unknown[]) {
  const fetchMock = vi.fn();
  for (const body of bodies) fetchMock.mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", fetchMock);
  return {
    client: new AkumaClient(new HttpClient({ baseUrl: "https://example.test" })),
    sent: () => fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.body]),
  };
}

describe("table scopes", () => {
  it("sends tableScopes exactly when the caller supplied it", async () => {
    const start = '{"mode":"column_scope","tenantColumn":"org_id","tenantValueType":"text","allowedTables":["app.ledger","app.orders"]';
    const via = { "app.items": { via: { column: "order_id", parent: "app.orders", parentKey: "id" } } };
    const cases: [AkumaTenantPolicyInput, string][] = [
      [input, start + "}"],
      [{ ...input, tableScopes: undefined }, start + "}"],
      [{ ...input, tableScopes: {} }, start + ',"tableScopes":{}}'],
      [{ ...input, tableScopes: scopes }, start + ',"tableScopes":{"app.ledger":{"tenantColumn":"owner_id"}}}'],
      [{ ...input, tableScopes: via }, start + ',"tableScopes":{"app.items":{"via":{"column":"order_id","parent":"app.orders","parentKey":"id"}}}}'],
      [{ mode: "schema_per_tenant", tableScopes: {} }, '{"mode":"schema_per_tenant","tableScopes":{}}'],
    ];
    try {
      for (const [body, wire] of cases) {
        const { client, sent } = answering(policy, validation);
        await client.upsertTenantPolicy("s%", body);
        await client.validateTenantPolicy("s%", body);
        const url = "https://example.test/v1/akuma/sources/s%25/tenant-policy";
        expect(sent()).toEqual([["PUT", url, wire], ["POST", url + "/validate", wire]]);
      }
      // What was read can be sent back, with and without scopes.
      for (const read of [policy, scoped]) {
        const { client, sent } = answering(read, read);
        const current = await client.getTenantPolicy("s");
        expect(current).toEqual(read);
        await client.upsertTenantPolicy("s", current);
        const body = JSON.parse(sent()[1][2]);
        expect(body).toEqual(read === scoped ? { ...stored, tableScopes: scopes } : stored);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends back what was read without the members it does not know", async () => {
    const via = { column: "order_id", parent: "app.orders", parentKey: "id" };
    const later = { ...scoped, later: { a: 1 }, tableScopes: {
      "app.ledger": { tenantColumn: "owner_id", later: 1 }, "app.items": { via: { ...via, later: [1] }, later: null } } };
    const { client, sent } = answering(later, later, validation);
    try {
      const current = await client.getTenantPolicy("s");
      await client.upsertTenantPolicy("s", current);
      await client.validateTenantPolicy("s", current);
      const want = { ...stored, tableScopes: { "app.ledger": { tenantColumn: "owner_id" }, "app.items": { via } } };
      expect(sent().slice(1).map(([, , body]) => JSON.parse(body))).toEqual([want, want]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks tableScopes, warnings and the validation in responses", async () => {
    const invalid = { code: "INVALID_RESPONSE" };
    const get = vi.fn(), post = vi.fn();
    const client = new AkumaClient({ get, post } as unknown as HttpClient);
    get.mockResolvedValueOnce({ ...policy, tableScopes: { "app.ledger": { tenantColumn: "owner_id", later: 1 } }, warnings: [{ code: "later", more: 1 }] });
    expect((await client.getTenantPolicy("s")).tableScopes?.["app.ledger"].tenantColumn).toBe("owner_id");
    const badScopes = [null, [], "x", ...[null, {}, { TenantColumn: "a" }, { tenantColumn: " " }, { tenantColumn: 1 }, { via: { column: "a", parent: "b" } },
      { tenantColumn: "a", via: { column: "a", parent: "b", parentKey: "c" } }, { tenantColumn: "a", via: null },
      { tenantColumn: null, via: { column: "a", parent: "b", parentKey: "c" } }, { via: null }].map((scope) => ({ "app.ledger": scope })), { "": { tenantColumn: "a" } }];
    for (const tableScopes of badScopes) {
      get.mockResolvedValueOnce({ ...policy, tableScopes });
      await expect(client.getTenantPolicy("s"), JSON.stringify(tableScopes)).rejects.toMatchObject(invalid);
    }
    for (const warnings of [null, {}, [null], ["contract_rebind"], [{ code: "" }], [{ table: "app.t" }], [{ code: "a", problem: 1 }], [{ code: "a", table: null }]]) {
      get.mockResolvedValueOnce({ ...policy, warnings });
      await expect(client.getTenantPolicy("s"), JSON.stringify(warnings)).rejects.toMatchObject(invalid);
    }

    post.mockResolvedValueOnce(validation);
    expect(await client.validateTenantPolicy("s", input)).toEqual(validation);
    const [first] = validation.resolution;
    for (const change of [{ valid: false }, { policy: null }, { policy: { ...stored, allowedTables: null } }, { policy: input }, { policy: { ...stored, tableScopes: null } },
      { warnings: null }, { warnings: undefined }, { resolution: null }, { resolution: [null] },
      ...[{ kind: "" }, { table: 1 }, { depth: -1 }, { depth: null }, { depth: 0.5 }, { evidence: null }, { evidence: [1] }, { column: null }].map((fields) => ({ resolution: [{ ...first, ...fields }] }))]) {
      post.mockResolvedValueOnce({ ...validation, ...change });
      await expect(client.validateTenantPolicy("s", input), JSON.stringify(change)).rejects.toMatchObject(invalid);
    }
    const problems = [{ path: "/tableScopes/app.items/via", code: "table_scope_via_unavailable" }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "invalid tenant policy", code: "tenant_policy_invalid", problems }, { status: 400 })));
    try {
      await expect(new AkumaClient(new HttpClient({ baseUrl: "https://example.test" })).validateTenantPolicy("s", input))
        .rejects.toMatchObject({ status: 400, data: { code: "tenant_policy_invalid", problems } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses badly formed scopes before HTTP", async () => {
    const http = { get: vi.fn(), post: vi.fn(), request: vi.fn() };
    const client = new AkumaClient(http as unknown as HttpClient);
    const invalid = { code: "INVALID_REQUEST" };
    const via = { column: "a", parent: "app.orders", parentKey: "id" };
    // JSON.stringify writes each of these as {}, which would remove the stored scopes.
    class Scopes { "app.t" = { tenantColumn: "a" }; }
    const notRecords = [new Map([["app.t", { tenantColumn: "a" }]]), new Map(), new Set(["app.t"]), new Date(), new Scopes(), Object.create(scopes)];
    for (const tableScopes of [null, [], ...notRecords, Object.fromEntries(Array.from({ length: 101 }, (_, i) => ["app.t" + i, { tenantColumn: "a" }])),
      ...[null, "owner_id", {}, { tenantColumn: " " }, { tenantColumn: "a", via }, { tenantColumn: "a", via: null },
        { tenantColumn: null, via }, { via: { ...via, parentKey: "" } }].map((scope) => ({ "app.t": scope }))]) {
      await expect(client.upsertTenantPolicy("s", { ...input, tableScopes } as never)).rejects.toMatchObject(invalid);
      await expect(client.validateTenantPolicy("s", { ...input, tableScopes } as never)).rejects.toMatchObject(invalid);
    }
    await expect(client.upsertTenantPolicy("s", { mode: "schema_per_tenant", tableScopes: scopes })).rejects.toMatchObject(invalid);
    await expect(client.validateTenantPolicy("s", null as never)).rejects.toMatchObject(invalid);
    await expect(client.validateTenantPolicy("s/1", input)).rejects.toMatchObject(invalid);
    for (const mock of Object.values(http)) expect(mock).not.toHaveBeenCalled();

    http.request.mockResolvedValue(policy);
    await client.upsertTenantPolicy("s", { ...input, tableScopes: Object.assign(Object.create(null), scopes) });
    expect(http.request.mock.calls[0][2].tableScopes).toEqual(scopes);
  });

  it("sends schema evidence as the caller stated it", async () => {
    const schema: AkumaSchemaRequest = {
      sourceId: "s", dialect: "mysql", keyEvidence: 1,
      tables: [{
        name: "app.t", columns: [{ name: "id", type: "int", facts: { notNull: true, typeKind: "base", unsigned: false } }],
        uniqueKeys: [["b", "a"]],
        facts: { ancestors: [], ordinaryChildren: false, partitionDescendants: [], partitionDescendantsComplete: true, keyGaps: ["column_grants"] },
      }],
    };
    const { client, sent } = answering({ status: "updated", policyWarnings: [{ code: "schema_evidence_not_persisted" }] });
    try {
      expect((await client.setSchema(schema)).policyWarnings).toEqual([{ code: "schema_evidence_not_persisted" }]);
      expect(JSON.parse(sent()[0][2])).toEqual(schema);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
