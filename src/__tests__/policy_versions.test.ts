import { afterEach, describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { HttpClient } from "../core/http";
import type { AkumaReportingContract, AkumaTableScope, AkumaTenantPolicyDraftInput, AkumaTenantPolicyInput } from "../index";

const digestA = "a".repeat(64), digestB = "b".repeat(64);
const input: AkumaTenantPolicyInput = { mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text", allowedTables: ["app.ledger"] };
const members = { ...input, rlsSessionSetting: null, tenantSchemaPrefix: null, sharedReferenceTables: [], sharedReferenceSchemas: [] };
const scopes: Record<string, AkumaTableScope> = { "app.ledger": { tenantColumn: "owner_id" } };
const saved = { ...members, sourceId: "s", policyRevision: 14, createdAt: "2026-01-01", updatedAt: "2026-01-02" };
const listed = {
  policyRevision: 12, event: "restored", provenance: "trigger", recordedAt: "2026-01-01", restoredFromRevision: 3, policyDigest: digestA,
  reportingContract: { state: "recorded", revision: 7, hash: digestB }, live: true,
};
const version = { ...listed, policy: { ...members, tableScopes: scopes } };
const deleted = {
  policyRevision: 11, event: "deleted", provenance: "migration", recordedAt: "2026-01-01", restoredFromRevision: null, policyDigest: null,
  reportingContract: { state: "not_applicable", revision: null, hash: null }, live: false,
};
const page = { versions: [listed, deleted], nextBefore: 11 };
const diff = { from: "3", to: "draft", changes: [
  { path: "/tenantColumn", op: "replace", from: "org_id", to: null }, { path: "/allowedTables", op: "add", to: "app.items" },
  { path: "/tableScopes/app.ledger", op: "remove", from: { tenantColumn: "owner_id" } }] };
const restored = { ...saved, restoredFromRevision: 3, tokensInvalidated: true, contractKept: { revision: 7, hash: digestB }, warnings: [{ code: "table_scopes_cleared" }] };
const activated = { ...saved, tokensInvalidated: true, reportingContract: null, warnings: [] };
const contract: AkumaReportingContract = { version: 1, tables: {} };
const draft = {
  draftId: "d", draftVersion: 2, draftDigest: digestA, basePolicyRevision: 13, baseContractRevision: null, policy: members,
  reportingContract: { disposition: "replace", contract, contractHash: digestB, warnings: [{ path: "/tables/app", code: "schema_evidence_missing" }] },
  valid: false, problems: [{ path: "/policy/tableScopes/app.ledger", code: "table_scope_type_mismatch", detail: "text" }],
  warnings: [{ code: "table_scopes_cleared" }], updatedAt: "2026-01-02",
};
const keptDraft = {
  ...draft, basePolicyRevision: null, reportingContract: { disposition: "keep", warnings: [] }, problems: [{ path: "/policy", code: "tenant_policy_fields_invalid" }],
  policy: { mode: "", tenantColumn: null, tenantValueType: null, rlsSessionSetting: null, tenantSchemaPrefix: null, allowedTables: [], sharedReferenceTables: [], sharedReferenceSchemas: [], tableScopes: {} },
};
const live = { expectedPolicyRevision: 13, expectedContractRevision: 0 };
const base = "https://example.test/v1/akuma/sources/s%25/tenant-policy";

function answering(...replies: [number, unknown][]) {
  const fetchMock = vi.fn();
  for (const [status, body] of replies) {
    fetchMock.mockResolvedValueOnce(status === 204 ? new Response(null, { status }) : Response.json(body, { status }));
  }
  vi.stubGlobal("fetch", fetchMock);
  return {
    client: new AkumaClient(new HttpClient({ baseUrl: "https://example.test" })),
    sent: () => fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.body]),
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the expectedRevision of a policy", () => {
  it("is sent exactly when the caller supplied it, as tableScopes is", async () => {
    const start = '{"mode":"column_scope","tenantColumn":"org_id","tenantValueType":"text","allowedTables":["app.ledger"]';
    for (const [tableScopes, scopesWire] of [[undefined, ""], [{}, ',"tableScopes":{}'], [scopes, ',"tableScopes":{"app.ledger":{"tenantColumn":"owner_id"}}']] as const) {
      const policy = { ...input, tableScopes };
      const { client, sent } = answering([200, saved], [200, saved], [200, saved], [200, saved], [200, saved]);
      expect((await client.upsertTenantPolicy("s%", policy)).policyRevision).toBe(14);
      await client.upsertTenantPolicy("s%", policy, {});
      await client.upsertTenantPolicy("s%", policy, { expectedRevision: undefined });
      await client.upsertTenantPolicy("s%", policy, { expectedRevision: 0 });
      await client.upsertTenantPolicy("s%", policy, { expectedRevision: 12 });
      expect(sent()).toEqual(["", "", "", ',"expectedRevision":0', ',"expectedRevision":12'].map((wire) => ["PUT", base, start + scopesWire + wire + "}"]));
    }
  });

  it("is never dropped after a refusal", async () => {
    for (const [status, body] of [[409, { error: "x", code: "tenant_policy_conflict", currentRevision: 13 }], [400, { error: "invalid JSON body" }], [500, { error: "x" }]] as const) {
      const { client, sent } = answering([status, body]);
      await expect(client.upsertTenantPolicy("s%", { mode: "schema_per_tenant" }, { expectedRevision: 12 })).rejects.toMatchObject({ status, data: body });
      expect(sent()).toEqual([["PUT", base, '{"mode":"schema_per_tenant","expectedRevision":12}']]);
    }
  });

  it("is a revision", async () => {
    const http = { request: vi.fn() };
    const client = new AkumaClient(http as unknown as HttpClient);
    for (const expectedRevision of [null, -1, 1.5, NaN, "1", true, 2 ** 53, 1e21]) {
      await expect(client.upsertTenantPolicy("s", input, { expectedRevision } as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    await expect(client.upsertTenantPolicy("s", input, null as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(client.upsertTenantPolicy("s", input, 3 as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(http.request).not.toHaveBeenCalled();
  });
});

describe("policy versions and drafts", () => {
  const reviewed = { policyDigest: digestA, contractHash: null, schemaDigest: digestB };
  const requests: [string, string, unknown, unknown, (client: AkumaClient) => Promise<unknown>][] = [
    ["GET", "/versions", undefined, page, (c) => c.listTenantPolicyVersions("s%")],
    ["GET", "/versions?limit=2&before=12", undefined, page, (c) => c.listTenantPolicyVersions("s%", { limit: 2, before: 12 })],
    ["GET", "/versions", undefined, { versions: [] }, (c) => c.listTenantPolicyVersions("s%", {})],
    ["GET", "/versions/12", undefined, version, (c) => c.getTenantPolicyVersion("s%", 12)],
    ["GET", "/versions/11", undefined, deleted, (c) => c.getTenantPolicyVersion("s%", 11)],
    ["GET", "/versions/diff?from=3&to=draft", undefined, diff, (c) => c.diffTenantPolicyVersions("s%", 3, "draft")],
    ["POST", "/versions/3/restore", live, restored, (c) => c.restoreTenantPolicyVersion("s%", 3, live)],
    ["POST", "/versions/3/restore", { ...live, clearTableScopes: true, reviewed }, { ...restored, contractKept: null, warnings: [] },
      (c) => c.restoreTenantPolicyVersion("s%", 3, { ...live, clearTableScopes: true, reviewed })],
    ["GET", "/draft", undefined, draft, (c) => c.getTenantPolicyDraft("s%")],
    ["PUT", "/draft", { policy: input }, draft, (c) => c.setTenantPolicyDraft("s%", { policy: input })],
    ["PUT", "/draft", { policy: { ...input, tableScopes: {} }, reportingContract: { disposition: "remove" }, expectedDraftVersion: 0 }, keptDraft,
      (c) => c.setTenantPolicyDraft("s%", { policy: { ...input, tableScopes: {} }, reportingContract: { disposition: "remove" }, expectedDraftVersion: 0 })],
    // The API stores a policy that breaks the rules, and says what is wrong with it.
    ["PUT", "/draft", { policy: { mode: "", tableScopes: scopes }, reportingContract: { disposition: "replace", contract }, expectedDraftId: "d", expectedDraftVersion: 2 }, keptDraft,
      (c) => c.setTenantPolicyDraft("s%", { policy: { mode: "", tableScopes: scopes }, reportingContract: { disposition: "replace", contract }, expectedDraftId: "d", expectedDraftVersion: 2 })],
    ["POST", "/draft/activate", { draftId: "d", draftDigest: digestA, ...live }, activated, (c) => c.activateTenantPolicyDraft("s%", { draftId: "d", draftDigest: digestA, ...live })],
    ["POST", "/draft/activate", { draftId: "d", draftDigest: digestA, ...live, reviewed: { ...reviewed, contractHash: digestB } }, { ...activated, reportingContract: { revision: 7, hash: digestB } },
      (c) => c.activateTenantPolicyDraft("s%", { draftId: "d", draftDigest: digestA, ...live, reviewed: { ...reviewed, contractHash: digestB } })],
  ];

  it("sends what the caller stated and returns the answer", async () => {
    for (const [method, path, body, reply, call] of requests) {
      const { client, sent } = answering([200, reply]);
      expect(await call(client), path).toEqual(reply);
      const [[sentMethod, url, raw]] = sent();
      expect([sentMethod, url, raw === undefined ? undefined : JSON.parse(raw)]).toEqual([method, base + path, body]);
    }
    const { client, sent } = answering([204, undefined], [200, {}]);
    await client.deleteTenantPolicyDraft("s%");
    expect(sent()).toEqual([["DELETE", base + "/draft", undefined]]);
    await expect(client.deleteTenantPolicyDraft("s%")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("sends back what was read without the members it does not know", async () => {
    const later = { ...draft.policy, later: 1, tableScopes: { "app.ledger": { tenantColumn: "owner_id", later: 1 } } };
    const { client, sent } = answering([200, { ...draft, policy: later }], [200, draft]);
    const { policy } = await client.getTenantPolicyDraft("s%");
    await client.setTenantPolicyDraft("s%", { policy });
    expect(JSON.parse(sent()[1][2])).toEqual({ policy: { ...members, tableScopes: scopes } });
  });

  it("keeps the body of a refusal", async () => {
    for (const [status, body] of [[404, { error: "not found" }], [409, { error: "x", code: "policy_draft_conflict" }], [503, { error: "x", code: "policy_history_unavailable" }]] as const) {
      for (const [, path, , , call] of requests) {
        const { client, sent } = answering([status, body]);
        await expect(call(client), path).rejects.toMatchObject({ status, data: body });
        expect(sent()).toHaveLength(1);
      }
    }
  });

  it("refuses an incomplete answer", async () => {
    const versionChanges = [{ policyRevision: 0 }, { event: "" }, { provenance: undefined }, { recordedAt: null }, { live: undefined }, { live: "yes" }, { restoredFromRevision: undefined }, { restoredFromRevision: "3" },
      { policyDigest: undefined }, { policyDigest: null }, { policyDigest: digestA.toUpperCase() }, { reportingContract: undefined }, { reportingContract: null }, ...[{ state: "" }, { revision: undefined }, { hash: undefined }, { hash: "b" }]
        .map((change) => ({ reportingContract: { ...listed.reportingContract, ...change } }))];
    const cases: [unknown, (client: AkumaClient) => Promise<unknown>][] = [
      ...[null, [], {}, { versions: null }, { versions: [null] }, { ...page, nextBefore: null }, { ...page, nextBefore: 0 }, ...versionChanges.map((change) => ({ versions: [{ ...listed, ...change }] }))]
        .map((body): [unknown, (c: AkumaClient) => Promise<unknown>] => [body, (c) => c.listTenantPolicyVersions("s")]),
      ...[...versionChanges, { policyRevision: 13 }, { policy: undefined }, { policy: null }, { policy: input }, { policy: { ...members, mode: "later" } }, { policy: { ...members, tableScopes: null } }, { event: "deleted", policyDigest: null }]
        .map((change): [unknown, (c: AkumaClient) => Promise<unknown>] => [{ ...version, ...change }, (c) => c.getTenantPolicyVersion("s", 12)]),
      ...[{ from: "4" }, { from: 3 }, { to: "live" }, { changes: null }, ...[null, { path: "/a", op: "move", from: 1, to: 2 }, { op: "add", to: 1 }, { path: "/a", op: "add" }, { path: "/a", op: "add", from: 1, to: 1 }, { path: "/a", op: "remove", to: 1 }, { path: "/a", op: "replace", from: 1 }]
        .map((change) => ({ changes: [change] }))].map((change): [unknown, (c: AkumaClient) => Promise<unknown>] => [{ ...diff, ...change }, (c) => c.diffTenantPolicyVersions("s", 3, "draft")]),
      ...[{ restoredFromRevision: 4 }, { restoredFromRevision: undefined }, { tokensInvalidated: false }, { tokensInvalidated: undefined }, { contractKept: undefined }, { contractKept: { revision: 0, hash: digestB } }, { contractKept: { revision: 1, hash: "b" } },
        { warnings: undefined }, { warnings: null }, { policyRevision: 0 }, { allowedTables: null }].map((change): [unknown, (c: AkumaClient) => Promise<unknown>] => [{ ...restored, ...change }, (c) => c.restoreTenantPolicyVersion("s", 3, live)]),
      ...[{ tokensInvalidated: undefined }, { reportingContract: undefined }, { reportingContract: [] }, { warnings: undefined }, { sourceId: "" }]
        .map((change): [unknown, (c: AkumaClient) => Promise<unknown>] => [{ ...activated, ...change }, (c) => c.activateTenantPolicyDraft("s", { draftId: "d", draftDigest: digestA, ...live })]),
      ...[{ draftId: "" }, { draftVersion: 0 }, { draftDigest: "" }, { basePolicyRevision: undefined }, { baseContractRevision: undefined }, { baseContractRevision: 0 }, { valid: null }, { problems: null }, { problems: [{ path: "/a", code: "" }] },
        { problems: [{ path: "/a", code: "b", detail: null }] }, { warnings: null }, { updatedAt: undefined }, { policy: null }, { policy: { ...members, mode: undefined } }, { policy: { ...members, allowedTables: null } },
        { policy: { ...members, tenantColumn: undefined } }, { policy: { ...members, tableScopes: null } }, { policy: { ...members, tableScopes: { "app.t": {} } } }, { reportingContract: undefined },
        ...[{ disposition: "keep" }, { disposition: "remove", contract: undefined }, { disposition: "later" }, { contract: undefined }, { contract: { version: 2, tables: {} } }, { contractHash: undefined }, { warnings: undefined }]
          .map((change) => ({ reportingContract: { ...draft.reportingContract, ...change } })), { reportingContract: { disposition: "keep" } }]
        .map((change): [unknown, (c: AkumaClient) => Promise<unknown>] => [{ ...draft, ...change }, (c) => c.getTenantPolicyDraft("s")]),
    ];
    for (const [body, call] of cases) {
      await expect(call(answering([200, body]).client), JSON.stringify(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    // An event, a state and members of a later server.
    const later = { ...version, event: "imported", more: 1, reportingContract: { ...listed.reportingContract, state: "later" } };
    expect(await answering([200, later]).client.getTenantPolicyVersion("s", 12)).toEqual(later);
  });

  it("refuses a badly formed request before HTTP", async () => {
    const http = { get: vi.fn(), post: vi.fn(), request: vi.fn(), deleteNoContent: vi.fn() };
    const client = new AkumaClient(http as unknown as HttpClient);
    const invalid = { code: "INVALID_REQUEST" };
    const activation = { draftId: "d", draftDigest: digestA, ...live };
    for (const options of [null, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: "2" }, { before: 0 }, { before: null }, { before: 2 ** 53 }]) {
      await expect(client.listTenantPolicyVersions("s", options as never)).rejects.toMatchObject(invalid);
    }
    for (const revision of [0, -1, 1.5, "1", null, NaN, 2 ** 53]) {
      await expect(client.getTenantPolicyVersion("s", revision as never)).rejects.toMatchObject(invalid);
      await expect(client.restoreTenantPolicyVersion("s", revision as never, live)).rejects.toMatchObject(invalid);
      await expect(client.diffTenantPolicyVersions("s", revision as never, "live")).rejects.toMatchObject(invalid);
      await expect(client.diffTenantPolicyVersions("s", "draft", revision as never)).rejects.toMatchObject(invalid);
    }
    const badWrites = [null, {}, { expectedPolicyRevision: 1 }, { expectedContractRevision: 1 }, { ...live, expectedPolicyRevision: -1 }, { ...live, expectedContractRevision: null }, { ...live, expectedPolicyRevision: "1" },
      ...[null, {}, { policyDigest: digestA, schemaDigest: digestB }, { ...reviewed, contractHash: "b" }, { ...reviewed, policyDigest: "" }, { ...reviewed, schemaDigest: null }].map((value) => ({ ...live, reviewed: value }))];
    for (const request of badWrites) {
      await expect(client.restoreTenantPolicyVersion("s", 1, request as never), JSON.stringify(request)).rejects.toMatchObject(invalid);
      await expect(client.activateTenantPolicyDraft("s", (request && { draftId: "d", draftDigest: digestA, ...request }) as never), JSON.stringify(request)).rejects.toMatchObject(invalid);
    }
    await expect(client.restoreTenantPolicyVersion("s", 1, { ...live, clearTableScopes: "yes" } as never)).rejects.toMatchObject(invalid);
    await expect(client.activateTenantPolicyDraft("s", { ...activation, draftId: " " })).rejects.toMatchObject(invalid);
    await expect(client.activateTenantPolicyDraft("s", { ...activation, draftDigest: "a" })).rejects.toMatchObject(invalid);
    for (const value of [null, {}, { policy: null }, { policy: {} }, { policy: { ...input, tableScopes: null } }, { policy: { ...input, tableScopes: new Map() } }, { policy: { ...input, tableScopes: { "app.t": {} } } },
      ...[{ expectedDraftId: "" }, { expectedDraftId: null }, { expectedDraftVersion: -1 }, { expectedDraftVersion: null }, { reportingContract: null }, { reportingContract: {} }, { reportingContract: { disposition: "later" } },
        { reportingContract: { disposition: "replace" } }, { reportingContract: { disposition: "keep", contract } }].map((change) => ({ policy: input, ...change }))]) {
      await expect(client.setTenantPolicyDraft("s", value as unknown as AkumaTenantPolicyDraftInput), JSON.stringify(value)).rejects.toMatchObject(invalid);
    }
    for (const call of [() => client.listTenantPolicyVersions("s/1"), () => client.getTenantPolicyVersion("s/1", 1), () => client.diffTenantPolicyVersions("s/1", 1, "live"), () => client.restoreTenantPolicyVersion("s/1", 1, live),
      () => client.getTenantPolicyDraft("s/1"), () => client.setTenantPolicyDraft("s/1", { policy: input }), () => client.deleteTenantPolicyDraft("s/1"), () => client.activateTenantPolicyDraft("s/1", activation)]) {
      await expect(call()).rejects.toMatchObject(invalid);
    }
    for (const mock of Object.values(http)) expect(mock).not.toHaveBeenCalled();
  });
});
