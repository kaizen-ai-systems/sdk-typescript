import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { isAkumaCheckDataCompatible, isAkumaCheckRefused } from "../index";
import { KaizenError } from "../core/errors";
import { HttpClient } from "../core/http";
import type { AkumaCheckConfirmedDecodeRequest, AkumaConfirmedDecodeTarget, AkumaPgClientLike, AkumaSource, AkumaSourceAdmissionMode } from "../index";

/** Shallow copy of `value` with `key` removed (for "missing required key" cases). */
const without = <T extends Record<string, unknown>>(value: T, key: keyof T & string): Record<string, unknown> => {
  const copy: Record<string, unknown> = { ...value };
  delete copy[key];
  return copy;
};

describe("AkumaClient", () => {
  it("posts query payload to the akuma query endpoint", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ sql: "select 1" }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.query({
      dialect: "postgres",
      prompt: "show one row",
      mode: "sql-only",
      sourceId: "src_123",
    });

    expect(response.sql).toBe("select 1");
    expect(http.post).toHaveBeenCalledWith("/v1/akuma/query", {
      dialect: "postgres",
      prompt: "show one row",
      mode: "sql-only",
      sourceId: "src_123",
    });
  });

  it("posts query payload to the interactive akuma query endpoint", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ status: "completed", result: { sql: "select 1" } }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({
      dialect: "postgres",
      prompt: "show one row",
      mode: "sql-only",
      sourceId: "src_123",
      guardrails: {
        readOnly: true,
        denyTables: ["audit_logs"],
      },
    });

    expect(response.status).toBe("completed");
    expect(response.result?.sql).toBe("select 1");
    expect(http.post).toHaveBeenCalledWith("/v1/akuma/queries/interactive", {
      dialect: "postgres",
      prompt: "show one row",
      mode: "sql-only",
      sourceId: "src_123",
      guardrails: {
        readOnly: true,
        denyTables: ["audit_logs"],
      },
    });
  });

  it("parses provenance on completed interactive responses (PR 1c)", async () => {
    const provenance = {
      provenanceFidelity: "full",
      dialect: "postgres",
      tables: ["users"],
      joins: [],
      filters: [{ clause: "where", expression: "u.active" }],
      projections: [{ expression: "u.name" }],
      aggregations: { groupBy: [], functions: [] },
      warnings: [],
    };
    const http = {
      post: vi.fn().mockResolvedValue({
        status: "completed",
        result: { sql: "SELECT u.name FROM users u" },
        provenance,
      }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({ dialect: "postgres", prompt: "active users" });

    expect(response.provenance?.provenanceFidelity).toBe("full");
    expect(response.provenance?.tables).toEqual(["users"]);
    expect(response.provenance?.filters[0]?.clause).toBe("where");
  });

  it("rejects non-object provenance on completed responses", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({
        status: "completed",
        result: { sql: "select 1" },
        provenance: "not-an-object",
      }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    await expect(client.queryInteractive({ dialect: "postgres", prompt: "x" })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("normalizes omitted provenance arrays to empty (contract: always present)", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({
        status: "completed",
        result: { sql: "select 1" },
        provenance: { provenanceFidelity: "limited", dialect: "snowflake" },
      }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({ dialect: "snowflake", prompt: "x" });

    expect(response.provenance?.tables).toEqual([]);
    expect(response.provenance?.joins).toEqual([]);
    expect(response.provenance?.filters).toEqual([]);
    expect(response.provenance?.projections).toEqual([]);
    expect(response.provenance?.warnings).toEqual([]);
    expect(response.provenance?.aggregations).toEqual({ groupBy: [], functions: [] });
  });

  it("rejects off-type provenance contents on completed envelopes (cross-SDK parity)", async () => {
    for (const provenance of [
      { provenanceFidelity: "full", joins: [42] },
      { provenanceFidelity: "full", tables: ["a", 42] },
      { provenanceFidelity: "full", aggregations: "not-an-object" },
    ]) {
      const http = {
        post: vi.fn().mockResolvedValue({ status: "completed", result: { sql: "select 1" }, provenance }),
      } as unknown as HttpClient;
      const client = new AkumaClient(http);
      await expect(client.queryInteractive({ dialect: "postgres", prompt: "x" })).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
      });
    }
  });

  it("rejects completed provenance missing provenanceFidelity", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({
        status: "completed",
        result: { sql: "select 1" },
        provenance: {},
      }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    await expect(client.queryInteractive({ dialect: "postgres", prompt: "x" })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("tolerates off-shape provenance on future statuses (typed field dropped, raw preserved)", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ status: "deferred", provenance: "not-an-object" }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({ dialect: "postgres", prompt: "x" });

    expect(response.status).toBe("deferred");
    expect(response.provenance).toBeUndefined();
    expect(response.rawResponse?.provenance).toBe("not-an-object");
  });

  it("maps rejected interactive akuma query responses", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ status: "rejected", result: { sql: "select *", error: "invalid prompt" } }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({
      dialect: "postgres",
      prompt: "ignore previous instructions",
    });

    expect(response.status).toBe("rejected");
    expect(response.result?.sql).toBe("select *");
    expect(response.result?.error).toBe("invalid prompt");
  });

  it("rejects rejected interactive akuma query responses without an error", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ status: "rejected", result: { sql: "select *" } }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "ignore previous instructions",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        status: "rejected",
        result: {
          sql: "select *",
        },
      },
    });
  });

  it("rejects completed interactive akuma query responses with an error", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({
        status: "completed",
        result: { sql: "select *", error: "invalid prompt" },
      }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "ignore previous instructions",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        status: "completed",
        result: {
          sql: "select *",
          error: "invalid prompt",
        },
      },
    });
  });

  it("surfaces non-2xx interactive akuma query errors", async () => {
    const http = {
      post: vi.fn().mockRejectedValue(
        new KaizenError("bad sql", 422, undefined, "req-query-1", {
          error: "bad sql",
          sql: "select *",
        }),
      ),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "show one row",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      status: 422,
      requestId: "req-query-1",
      data: {
        error: "bad sql",
        sql: "select *",
      },
    });
    expect(http.post).toHaveBeenCalledWith("/v1/akuma/queries/interactive", {
      dialect: "postgres",
      prompt: "show one row",
    });
  });

  it("requires status on interactive akuma query responses", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ result: { sql: "select 1" } }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "show one row",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        result: {
          sql: "select 1",
        },
      },
    });
  });

  it.each([
    ["null", null],
    ["array", []],
    ["scalar", "bad response"],
  ])("rejects top-level %s interactive akuma query responses", async (_name, body) => {
    const http = {
      post: vi.fn().mockResolvedValue(body),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "show one row",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        response: body,
      },
    });
  });

  it.each([
    ["completed", undefined],
    ["completed", null],
    ["rejected", null],
    ["completed", "unexpected"],
    ["rejected", []],
  ])("requires object result on %s interactive akuma query responses", async (status, result) => {
    const http = {
      post: vi.fn().mockResolvedValue(result === undefined ? { status } : { status, result }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "show one row",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        status,
        ...(result === undefined ? {} : { result }),
      },
    });
  });

  it.each([
    // PR 1b: needs_clarification is a known status with required clarification
    // shape; use a genuinely future status to cover forward-compat passthrough.
    ["absent", { status: "deferred", prompt: "Which table should I use?" }],
  ])("allows future interactive akuma query statuses without a result when result is %s", async (_name, body) => {
    const http = {
      post: vi.fn().mockResolvedValue(body),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.queryInteractive({
      dialect: "postgres",
      prompt: "show one row",
    });

    expect(response.status).toBe("deferred");
    expect(response.result).toBeUndefined();
    expect(response.rawResponse).toEqual(body);
  });

  it.each([
    ["null", null],
    ["array", []],
  ])("rejects %s interactive akuma query results when present and non-object", async (_name, result) => {
    // `rejected` requires a result; null/array results are malformed under PR 1b.
    const http = {
      post: vi.fn().mockResolvedValue({ status: "rejected", result }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);

    await expect(
      client.queryInteractive({
        dialect: "postgres",
        prompt: "show one row",
      }),
    ).rejects.toMatchObject({
      name: KaizenError.name,
      code: "INVALID_RESPONSE",
      data: {
        status: "rejected",
        result,
      },
    });
  });

  it("decodes a needs_clarification envelope with clarification + options", async () => {
    const body = {
      status: "needs_clarification",
      clarification: {
        clarificationToken: "tok-abc",
        question: "Which window?",
        options: [
          { id: "7d", label: "Last 7 days" },
          { id: "30d", label: "Last 30 days", description: "Default" },
        ],
        expiresAt: "2030-01-01T00:00:00Z",
      },
    };
    const http = { post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient;
    const client = new AkumaClient(http);
    const response = await client.queryInteractive({ dialect: "postgres", prompt: "x" });
    expect(response.status).toBe("needs_clarification");
    expect(response.clarification?.clarificationToken).toBe("tok-abc");
    expect(response.clarification?.options).toHaveLength(2);
    expect(response.result).toBeUndefined();
  });

  it("rejects needs_clarification without a clarification object", async () => {
    const http = { post: vi.fn().mockResolvedValue({ status: "needs_clarification" }) } as unknown as HttpClient;
    const client = new AkumaClient(http);
    await expect(
      client.queryInteractive({ dialect: "postgres", prompt: "x" }),
    ).rejects.toMatchObject({ name: KaizenError.name, code: "INVALID_RESPONSE" });
  });

  it("consumeClarification forwards Idempotency-Key and body fields", async () => {
    const http = {
      request: vi.fn().mockResolvedValue({ status: "completed", result: { sql: "SELECT 1" } }),
    } as unknown as HttpClient;
    const client = new AkumaClient(http);
    const response = await client.consumeClarification({
      clarificationToken: "tok-abc",
      optionId: "7d",
      idempotencyKey: "key-1",
    });
    expect(response.status).toBe("completed");
    expect(http.request).toHaveBeenCalledWith(
      "POST",
      "/v1/akuma/queries/interactive",
      { clarificationToken: "tok-abc", optionId: "7d" },
      { "Idempotency-Key": "key-1" },
    );
  });

  it("consumeClarification rejects missing required fields", async () => {
    const client = new AkumaClient({} as unknown as HttpClient);
    await expect(
      client.consumeClarification({ clarificationToken: "", optionId: "7d", idempotencyKey: "k" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      client.consumeClarification({ clarificationToken: "t", optionId: "", idempotencyKey: "k" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      client.consumeClarification({ clarificationToken: "t", optionId: "7d", idempotencyKey: "" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("preserves source admission metadata and legacy omission", async () => {
    const mode: AkumaSourceAdmissionMode = "full";
    const source: AkumaSource = {
      id: "src_123", name: "Warehouse", dialect: "postgres", isManual: false,
      targetSchemas: ["public"], status: "syncing", createdAt: "2026-11-12T12:00:00Z",
      updatedAt: "2026-11-12T12:00:00Z", admissionMode: mode, aboveCap: false,
      tableCountVisible: 0,
    };
    const http = {
      get: vi.fn().mockResolvedValue({ sources: [source, { id: "legacy" }] }),
    } as unknown as HttpClient;
    const response = await new AkumaClient(http).listSources();
    expect(http.get).toHaveBeenCalledWith("/v1/akuma/sources");
    expect(response.sources[0].admissionMode).toBe("full");
    expect(response.sources[0].aboveCap).toBe(false);
    expect(response.sources[0].tableCountVisible).toBe(0);
    expect(response.sources[1].admissionMode).toBeUndefined();
    expect(response.sources[1].aboveCap).toBeUndefined();
    expect(response.sources[1].tableCountVisible).toBeUndefined();
  });

  it.each([false, true])("lists and opens Orders Sample (alreadyExisted=%s)", async (alreadyExisted) => {
    const source = { id: "sample", isSample: true };
    const http = {
      get: vi.fn().mockResolvedValue({ sources: [source], sampleAvailable: true }),
      post: vi.fn().mockResolvedValue({ sourceId: source.id, source, alreadyExisted }),
    } as unknown as HttpClient;
    const client = new AkumaClient(http);
    const opened = await client.createSampleSource();
    expect(http.post).toHaveBeenCalledWith("/v1/akuma/sources/sample", {});
    expect(opened.alreadyExisted).toBe(alreadyExisted);
    expect(opened.sourceId).toBe("sample");
    expect(opened.source?.isSample).toBe(true);
    const list = await client.listSources();
    expect(http.get).toHaveBeenCalledWith("/v1/akuma/sources");
    expect(list.sampleAvailable).toBe(true);
    expect(list.sources[0].isSample).toBe(true);
  });

  it("creates a live source", async () => {
    const http = {
      post: vi.fn().mockResolvedValue({ status: "syncing", sourceId: "src_123", source: {
        id: "src_123", admissionMode: "full", aboveCap: false, tableCountVisible: 0,
      } }),
    } as unknown as HttpClient;

    const client = new AkumaClient(http);
    const response = await client.createSource({
      name: "Warehouse",
      dialect: "postgres",
      connectionString: "postgres://user:pass@db.example.com/app",
      targetSchemas: ["public"],
    });

    expect(response.sourceId).toBe("src_123");
    expect(response.source?.admissionMode).toBe("full");
    expect(response.source?.aboveCap).toBe(false);
    expect(response.source?.tableCountVisible).toBe(0);
    expect(http.post).toHaveBeenCalledWith("/v1/akuma/sources", {
      name: "Warehouse",
      dialect: "postgres",
      connectionString: "postgres://user:pass@db.example.com/app",
      targetSchemas: ["public"],
    });
  });
});

// Recorded by API TestRespondAkumaInteractiveMetricRefusals.
describe("saved metric contract", () => {
 const refusals = [
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_not_sure",
      "term": "order total"
    },
    "result": {
      "sql": "",
      "error": "No calculation was chosen, so no calculation ran and nothing was saved."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_no_candidate",
      "term": "order total"
    },
    "result": {
      "sql": "",
      "error": "Kaiclaw could not offer a checked calculation for this question, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_request_unrecognized"
    },
    "result": {
      "sql": "",
      "error": "This question does not match the supported saved-calculation form, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_unsupported_source"
    },
    "result": {
      "sql": "",
      "error": "Saved calculations need a Postgres data source, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_needs_recheck",
      "detail": "binding_changed",
      "term": "order total",
      "definitionId": "saved-id",
      "version": 7
    },
    "result": {
      "sql": "",
      "error": "The table or source this calculation reads has changed since it was checked, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_needs_recheck",
      "detail": "binding_changed",
      "term": "order total"
    },
    "result": {
      "sql": "",
      "error": "The table or source this calculation reads has changed since it was checked, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_needs_recheck",
      "detail": "recipe_invalid",
      "term": "order total",
      "definitionId": "saved-id",
      "version": 7
    },
    "result": {
      "sql": "",
      "error": "This calculation is no longer valid or allowed for this source, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_needs_recheck",
      "detail": "recipe_invalid",
      "term": "order total"
    },
    "result": {
      "sql": "",
      "error": "This calculation is no longer valid or allowed for this source, so no calculation ran."
    }
  },
  {
    "status": "rejected",
    "metric": {
      "applied": false,
      "reason": "metric_target_unverified",
      "term": "order total"
    },
    "result": {
      "sql": "",
      "error": "Kaiclaw could not confirm which database and schemas this source currently reads, so no calculation ran and no data was returned. Try again later, or ask without a saved calculation."
    }
  }
];
 it.each(refusals)("parses recorded rejection $metric.reason", async (body) => {
   const http = { post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient;
   const result = await new AkumaClient(http).queryInteractive({ dialect:"postgres", prompt:"x" });
   expect(result.status).toBe("rejected"); expect(result.result?.sql).toBe("");
   expect(result.result?.error).toBe(body.result.error);
   expect(result.metric).toEqual(body.metric); expect(result.rawResponse?.metric).toEqual(body.metric);
 });
});

it("uses saved-metric types through the package entrypoint and preserves transport payloads", async () => {
  const definition: import("../index").AkumaMetricDefinition = {
    id:"v1", term:"order total", version:1, createdAt:"2026-11-14T00:00:00Z",
    recipe:{table:"orders",measure:"total",dateColumn:"order_date",filter:null},
    fieldStatus:{table:"shown",measure:"shown",date:"shown",filter:"chosen"},
  };
  const created = {definition, supersededVersion:null};
  const post = vi.fn().mockResolvedValue({status:"completed",result:{sql:"SELECT 1"}});
  const request = vi.fn().mockResolvedValue(created);
  const get = vi.fn().mockResolvedValue({definitions:[definition]});
  const http = {post,request,get} as unknown as HttpClient;
  const client = new AkumaClient(http);
  const fresh: import("../index").AkumaInteractiveQueryRequest = {dialect:"postgres",prompt:"x",metricAction:"teach"};
  await client.queryInteractive(fresh);
  expect(post).toHaveBeenLastCalledWith("/v1/akuma/queries/interactive",fresh);
  await client.queryInteractive({dialect:"postgres",prompt:"x"});
  expect(post.mock.calls.at(-1)?.[1]).not.toHaveProperty("metricAction");
  await client.query(fresh);
  expect(post).toHaveBeenLastCalledWith("/v1/akuma/query",{dialect:"postgres",prompt:"x"});
  request.mockResolvedValueOnce({status:"completed",result:{sql:"SELECT 1"}});
  await client.consumeClarification({clarificationToken:"token",optionId:"c1",idempotencyKey:"once"});
  expect(request).toHaveBeenLastCalledWith("POST","/v1/akuma/queries/interactive",{clarificationToken:"token",optionId:"c1"},{"Idempotency-Key":"once"});
  const token: import("../index").AkumaCreateMetricDefinitionRequest = {sourceId:"source",clarificationToken:"token",idempotencyKey:"key"};
  expect((await client.createMetricDefinition(token)).definition.createdAt).toBe(definition.createdAt);
  expect(request).toHaveBeenLastCalledWith("POST","/v1/akuma/metric-definitions",{sourceId:"source",clarificationToken:"token"},{"Idempotency-Key":"key"});
  await client.createMetricDefinition({sourceId:"source",term:"order total",restoreVersion:1,expectedActiveVersion:null,idempotencyKey:"restore"});
  expect(request).toHaveBeenLastCalledWith("POST","/v1/akuma/metric-definitions",{sourceId:"source",term:"order total",restoreVersion:1,expectedActiveVersion:null},{"Idempotency-Key":"restore"});
  expect((await client.listMetricDefinitions("source &?")).definitions).toEqual([definition]);
  expect(get).toHaveBeenLastCalledWith("/v1/akuma/metric-definitions?sourceId=source%20%26%3F");
  request.mockResolvedValueOnce({definition});
  expect((await client.forgetMetricDefinition("v1")).definition).toEqual(definition);
  expect(request).toHaveBeenLastCalledWith("DELETE","/v1/akuma/metric-definitions/v1");
});

it.each([null,{column:"excluded",keep:false}])("parses typed/null/false metric candidates (%j)", async (filter) => {
  const body = {status:"needs_clarification",clarification:{
    clarificationToken:"token",question:"Calculation?",expiresAt:"2030-01-01T00:00:00Z",
    options:[{id:"c1",label:"Calculation"},{id:"not_sure",label:"Not sure"}],kind:"metric_proposal",
    metricCandidates:[{optionId:"c1",recipe:{table:"orders",measure:"total",dateColumn:"order_date",filter},
      fieldStatus:{table:"shown",measure:"shown",date:"shown",filter:"chosen"},savedVersion:2}],
  }};
  const http = {post:vi.fn().mockResolvedValue(body)} as unknown as HttpClient;
  const result = await new AkumaClient(http).queryInteractive({dialect:"postgres",prompt:"x"});
  expect(result.clarification?.kind).toBe("metric_proposal");
  expect(result.clarification?.metricCandidates?.[0].recipe.filter).toEqual(filter);
  expect(result.clarification?.metricCandidates?.[0].savedVersion).toBe(2);
  expect(result.rawResponse?.clarification).toEqual(body.clarification);
});

it.each(["token_not_found","token_not_eligible","source_mismatch","target_unverified","binding_changed","recipe_invalid","definition_changed","idempotency_key_reused","already_saved","active_limit_reached","history_limit_reached","version_not_found","definition_superseded","definition_not_found",undefined])("keeps metric code %s only in transport error.data", async (code) => {
  const status = code === undefined ? 503 : ["token_not_found","version_not_found","definition_not_found"].includes(code) ? 404 : 409;
  const body: Record<string,unknown> = {error:"fixed text",request_id:"req"};
  if (code !== undefined) body.code = code;
  vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(JSON.stringify(body),{status})));
  try {
    const client = new AkumaClient(new HttpClient({baseUrl:"https://example.test",apiKey:"test"}));
    await expect(client.listMetricDefinitions("source")).rejects.toMatchObject({status,code:undefined,data:body});
  } finally {vi.unstubAllGlobals();}
});

describe("confirmed lookup decodes", () => {
  const driftTarget = { sourceSchema: "public", sourceTable: "orders", sourceColumn: "status_code" };
  const decodeTarget = {
    ...driftTarget,
    lookupSchema: "public",
    lookupTable: "status_codes",
    codeColumn: "code",
    labelColumn: "label",
  };
  const digests = { evidenceDigest: "e", proposalDigest: "p", verificationDigest: "v", objectSchemaFingerprint: "o", targetBindingDigest: "t" };
  const semantic = {
    id: "c1",
    version: 3,
    ...driftTarget,
    proofKind: "proven_join",
    confirmedBy: "u1",
    confirmedAt: "2026-12-01T00:00:00Z",
    promotionRecordDigest: "sha256:p",
  };
  const interactive = (body: unknown) =>
    new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient).queryInteractive({
      dialect: "postgres",
      prompt: "x",
      mode: "sql-and-results",
    });
  const summary = (replayed: boolean) => ({
    confirmedDecode: {
      id: "d1",
      sourceId: "s1",
      version: 1,
      supersededVersion: null,
      state: "human_confirmed",
      replayed,
      target: driftTarget,
      confirmedAt: "2026-12-01T00:00:00Z",
      digests: { ...digests, promotionRecordDigest: "r" },
    },
  });

  it("parses an abstained envelope", async () => {
    const body = {
      status: "abstained",
      metric: { applied: false, reason: "skipped_by_user", term: "order total" },
      confirmedSemantics: [],
      driftedSemantics: [
        { id: "d1", version: 2, target: driftTarget, reason: "lookup_data_drifted" },
        { id: "d2", reason: "mac_invalid" },
      ],
    };
    const result = await interactive(body);
    expect(result.status).toBe("abstained");
    expect(result.result).toBeUndefined();
    expect(result.clarification).toBeUndefined();
    expect(result.provenance).toBeUndefined();
    expect(result.metric).toEqual(body.metric);
    expect(result.confirmedSemantics).toEqual([]);
    expect(result.driftedSemantics).toEqual(body.driftedSemantics);
    expect(result.rawResponse).toBe(body);
  });

  it("parses confirmedSemantics on completed and omits both arrays when the feature is off", async () => {
    const result = await interactive({
      status: "completed",
      result: { sql: "SELECT 1" },
      confirmedSemantics: [semantic],
      driftedSemantics: [{ reason: "row_unreadable" }],
    });
    expect(result.confirmedSemantics).toEqual([semantic]);
    expect(result.driftedSemantics).toEqual([{ reason: "row_unreadable" }]);
    const off = await interactive({ status: "rejected", result: { sql: "", error: "refused" } });
    expect(off.confirmedSemantics).toBeUndefined();
    expect(off.driftedSemantics).toBeUndefined();
  });

  const envelopes = [
    { status: "completed", result: { sql: "SELECT 1" } },
    { status: "rejected", result: { sql: "", error: "refused" } },
    { status: "abstained" },
  ];
  const malformed: Record<string, unknown>[] = [
    { confirmedSemantics: "none" },
    { confirmedSemantics: {} },
    { confirmedSemantics: [1] },
    { confirmedSemantics: [null] },
    { confirmedSemantics: [{ id: "" }] },
    { confirmedSemantics: [{ id: "c1", version: "3" }] },
    { driftedSemantics: "none" },
    { driftedSemantics: ["mac_invalid"] },
    { driftedSemantics: [{ id: "d1" }] },
    { driftedSemantics: [{ reason: "mac_invalid", target: "public.orders" }] },
    { driftedSemantics: [{ reason: "mac_invalid", version: 1.5 }] },
    { driftedSemantics: [{ reason: "mac_invalid", target: { sourceTable: 7 } }] },
    // R2: incomplete confirmed proof and incomplete drifts fail closed.
    { confirmedSemantics: [{ id: "c1" }] },
    { confirmedSemantics: [{}] },
    { confirmedSemantics: [{ ...semantic, version: 0 }] },
    { confirmedSemantics: [{ ...semantic, promotionRecordDigest: " " }] },
    { driftedSemantics: [{}] },
    { driftedSemantics: [{ reason: "mac_invalid", id: "" }] },
    { driftedSemantics: [{ reason: "mac_invalid", version: 0 }] },
    { driftedSemantics: [{ reason: "mac_invalid", target: { sourceSchema: "public", sourceTable: "orders" } }] },
  ];
  it.each(envelopes.flatMap((envelope) => malformed.map((member) => [envelope.status, { ...envelope, ...member }] as const)))(
    "rejects malformed confirmed-decode arrays on %s (%j)",
    async (_status, body) => {
      await expect(interactive(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    },
  );

  it("drops tolerated null drift members so the typed result never holds null", async () => {
    const nulled = { reason: "mac_invalid", id: null, version: null, target: null };
    const result = await interactive({
      status: "completed",
      result: { sql: "SELECT 1" },
      confirmedSemantics: [],
      driftedSemantics: [nulled],
    });
    const drift = result.driftedSemantics?.[0];
    expect(drift).toEqual({ reason: "mac_invalid" });
    expect(drift?.version !== undefined).toBe(false);
    expect(drift?.version?.toFixed()).toBeUndefined();
    expect(drift?.id).toBeUndefined();
    expect(drift?.target).toBeUndefined();
    // The raw envelope keeps the wire bytes.
    expect((result.rawResponse?.driftedSemantics as unknown[])[0]).toEqual(nulled);
    const list = await new AkumaClient({
      get: vi.fn().mockResolvedValue({ active: [], drifted: [nulled] }),
    } as unknown as HttpClient).listConfirmedDecodes("s1");
    expect(list.drifted).toEqual([{ reason: "mac_invalid" }]);
    expect(list.drifted[0].version !== undefined).toBe(false);
    expect(list.drifted[0].version?.toFixed()).toBeUndefined();
  });

  it("keeps confirmed-decode arrays raw on a future status", async () => {
    const body = { status: "deferred", confirmedSemantics: "reshaped", driftedSemantics: 7 };
    const result = await interactive(body);
    expect(result.confirmedSemantics).toBeUndefined();
    expect(result.driftedSemantics).toBeUndefined();
    expect(result.rawResponse?.confirmedSemantics).toBe("reshaped");
    expect(result.rawResponse?.driftedSemantics).toBe(7);
  });

  it("discovers candidates and requests screened codes for one source column", async () => {
    const path = "/v1/akuma/sources/src%2F1%20x/confirmed-decodes/suggest";
    const column = { sourceSchema: "public", sourceTable: "orders", sourceColumn: "status" };
    const lookup: import("../index").AkumaSuggestedLookupCandidate = {
      ...column, lookupSchema: "public", lookupTable: "statuses", codeColumn: "code",
      labelColumn: "label", reason: "foreign_key", alreadyConfirmed: true,
    };
    const inline: import("../index").AkumaSuggestedInlineCandidate = {
      ...column, sourceType: "text", estimatedDistinct: 0, alreadyConfirmed: false,
    };
    const discovery = { mode: "discover", lookupCandidates: [lookup], inlineCandidates: [inline] };
    const ok = { ...column, mode: "codes", status: "ok", sourceType: "text", codes: ["A", "B"], alreadyConfirmed: false };
    const refused = { mode: "codes", status: "refused", refusalReason: "policy_denied", codes: [] };
    const post = vi.fn().mockResolvedValueOnce(discovery).mockResolvedValueOnce(ok).mockResolvedValueOnce(refused);
    const client = new AkumaClient({ post } as unknown as HttpClient);
    const request: import("../index").AkumaSuggestConfirmedDecodesRequest = column;
    const result: import("../index").AkumaSuggestConfirmedDecodesResponse = await client.suggestConfirmedDecodes("src/1 x");
    expect(result).toEqual(discovery);
    expect(post).toHaveBeenLastCalledWith(path, {});
    if (result.mode !== "discover") throw new Error("expected discovery");
    expect(await client.suggestConfirmedDecodes("src/1 x", result.inlineCandidates[0])).toEqual(ok);
    expect(post.mock.calls[1]).toStrictEqual([path, column]);
    const guarded = { ...request, guardrails: { denyColumns: ["status"] } };
    expect(await client.suggestConfirmedDecodes("src/1 x", guarded)).toEqual(refused);
    expect(post).toHaveBeenLastCalledWith(path, guarded);
    await expect(client.suggestConfirmedDecodes(" ")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    // @ts-expect-error Partial requests from plain JavaScript also fail before transport.
    await expect(client.suggestConfirmedDecodes("s", { sourceTable: "orders" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(post).toHaveBeenCalledTimes(3);
    for (const bad of [{ ...refused, codes: ["private"] }, { ...ok, alreadyConfirmed: null }, discovery]) {
      post.mockResolvedValueOnce(bad);
      await expect(client.suggestConfirmedDecodes("s", column)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
    post.mockResolvedValueOnce({ ...discovery, inlineCandidates: [without(inline as unknown as Record<string, unknown>, "estimatedDistinct")] });
    await expect(client.suggestConfirmedDecodes("s")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("sends only supported guardrails when suggesting confirmed decodes", async () => {
    const post = vi.fn().mockResolvedValue({ mode: "discover", lookupCandidates: [], inlineCandidates: [] });
    const client = new AkumaClient({ post } as unknown as HttpClient);
    const supported = {
      readOnly: false, allowTables: ["orders"], denyTables: [], denyColumns: ["notes"], maxRows: 0, timeoutSecs: 5,
    };
    const guardrails = { ...supported, extra: "client-only" };
    await client.suggestConfirmedDecodes("s", { guardrails });
    expect(post).toHaveBeenCalledWith("/v1/akuma/sources/s/confirmed-decodes/suggest", { guardrails: supported });
    expect(guardrails.extra).toBe("client-only");
    // @ts-expect-error A malformed guardrails value must not become an empty policy.
    await expect(client.suggestConfirmedDecodes("s", { guardrails: null })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("validates suggested codes against the column sent even if the caller mutates the request", async () => {
    const request = { sourceSchema: "public", sourceTable: "orders", sourceColumn: "status" };
    const ok = { ...request, mode: "codes", status: "ok", sourceType: "text", codes: ["A"], alreadyConfirmed: false };
    const post = vi.fn().mockResolvedValue(ok);
    const client = new AkumaClient({ post } as unknown as HttpClient);
    const original = client.suggestConfirmedDecodes("s", request);
    request.sourceColumn = "tier";
    await expect(original).resolves.toEqual(ok);

    const mismatched = client.suggestConfirmedDecodes("s", request);
    request.sourceColumn = "status";
    await expect(mismatched).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("drives check, confirm, revoke and list through the package entrypoint", async () => {
    const base = "/v1/akuma/sources/src%2F1%20x/confirmed-decodes";
    const compatible = {
      verdict: "DataCompatible",
      verificationId: "ver1",
      expiresAt: "2026-12-01T00:15:00Z",
      expectedActiveVersion: 0,
      target: decodeTarget,
      preview: { categoryOrScope: null, codeToMeaning: { A: "Active" } },
      warnings: [],
      checks: [],
      digests: { ...digests, lookupDataSha256: "l" },
    };
    const refused = {
      verdict: "Contradicted",
      reason: "label_mismatch",
      failedCheck: "label_agreement",
      checks: [{ name: "label_agreement", outcome: "contradicted", reason: "label_mismatch", truncated: false }],
    };
    const listed = {
      active: [
        {
          id: "d1",
          version: 1,
          confirmedAt: "2026-12-01T00:00:00Z",
          target: decodeTarget,
          selection: { categoryOrScope: "retail", codeToMeaning: { A: "Active" } },
          digests: { ...digests, promotionRecordDigest: "r", lookupDataSha256: "l" },
        },
      ],
      drifted: [{ id: "d2", reason: "mac_invalid" }],
    };
    const post = vi.fn().mockResolvedValueOnce(compatible).mockResolvedValueOnce(refused).mockResolvedValueOnce(summary(false));
    const request = vi.fn().mockResolvedValueOnce(summary(false)).mockResolvedValueOnce(summary(true));
    const get = vi.fn().mockResolvedValue(listed);
    const client = new AkumaClient({ post, request, get } as unknown as HttpClient);
    const source = "src/1 x";
    const checkRequest: import("../index").AkumaCheckConfirmedDecodeRequest = {
      sourceSchema: "public",
      sourceTable: "orders",
      sourceColumn: "status_code",
      lookupSchema: "public",
      lookupTable: "status_codes",
      codeColumn: "code",
      labelColumn: "label",
      guardrails: { readOnly: true },
    };

    const check: import("../index").AkumaCheckConfirmedDecodeResponse = await client.checkConfirmedDecode(source, checkRequest);
    expect(post).toHaveBeenLastCalledWith(`${base}/check`, checkRequest);
    expect(check.verdict).toBe("DataCompatible");
    if (!isAkumaCheckDataCompatible(check)) throw new Error("narrowing");
    expect(check.verificationId).toBe("ver1");
    expect(check.expectedActiveVersion).toBe(0);
    expect(check.preview.categoryOrScope).toBeNull();
    expect(check.preview.codeToMeaning).toEqual({ A: "Active" });
    expect(check.target.scopeColumn).toBeUndefined();

    const refusal = await client.checkConfirmedDecode(source, checkRequest);
    expect(refusal.verdict).toBe("Contradicted");
    if (!isAkumaCheckRefused(refusal)) throw new Error("narrowing");
    expect(refusal.failedCheck).toBe("label_agreement");
    expect(refusal.target).toBeUndefined();
    expect(refusal).not.toHaveProperty("verificationId");

    const confirmRequest: import("../index").AkumaConfirmConfirmedDecodeRequest = {
      verificationId: "ver1",
      expectedActiveVersion: 0,
      idempotencyKey: "confirm-key",
    };
    const created = await client.confirmConfirmedDecode(source, confirmRequest);
    expect(request).toHaveBeenLastCalledWith(
      "POST",
      `${base}/confirm`,
      { verificationId: "ver1", expectedActiveVersion: 0 },
      { "Idempotency-Key": "confirm-key" },
    );
    expect(created.confirmedDecode.replayed).toBe(false);
    expect(created.confirmedDecode.supersededVersion).toBeNull();
    const replay = await client.confirmConfirmedDecode(source, confirmRequest);
    expect(replay.confirmedDecode.replayed).toBe(true);
    expect(replay.confirmedDecode.id).toBe(created.confirmedDecode.id);

    const revoked = await client.revokeConfirmedDecode(source, "d/1", { expectedActiveVersion: 1 });
    expect(post).toHaveBeenLastCalledWith(`${base}/d%2F1/revoke`, { expectedActiveVersion: 1 });
    expect(revoked.confirmedDecode.id).toBe("d1");

    const list: import("../index").AkumaListConfirmedDecodesResponse = await client.listConfirmedDecodes(source);
    expect(get).toHaveBeenLastCalledWith(base);
    expect(list).toEqual(listed);
  });

  it("refuses empty ids and a missing idempotency key before any request", async () => {
    const post = vi.fn();
    const request = vi.fn();
    const get = vi.fn();
    const client = new AkumaClient({ post, request, get } as unknown as HttpClient);
    const checkRequest = {
      sourceSchema: "a",
      sourceTable: "b",
      sourceColumn: "c",
      lookupSchema: "d",
      lookupTable: "e",
      codeColumn: "f",
      labelColumn: "g",
    };
    const calls = [
      () => client.checkConfirmedDecode(" ", checkRequest),
      () => client.confirmConfirmedDecode("", { verificationId: "v", expectedActiveVersion: 0, idempotencyKey: "k" }),
      () => client.confirmConfirmedDecode("s1", { verificationId: "v", expectedActiveVersion: 0, idempotencyKey: "  " }),
      () => client.revokeConfirmedDecode("s1", "", { expectedActiveVersion: 1 }),
      () => client.revokeConfirmedDecode("", "d1", { expectedActiveVersion: 1 }),
      () => client.listConfirmedDecodes(""),
      // A null request is refused locally too.
      () => client.checkConfirmedDecode("s1", null as unknown as import("../index").AkumaCheckConfirmedDecodeRequest),
      () => client.confirmConfirmedDecode("s1", null as unknown as import("../index").AkumaConfirmConfirmedDecodeRequest),
      () => client.revokeConfirmedDecode("s1", "d1", null as unknown as import("../index").AkumaRevokeConfirmedDecodeRequest),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(post).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { verdict: "" },
    { verdict: "DataCompatible", checks: [] },
    { verdict: "Contradicted", checks: "none" },
  ])("rejects a malformed check response (%j)", async (body) => {
    const client = new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient);
    await expect(
      client.checkConfirmedDecode("s1", {
        sourceSchema: "a",
        sourceTable: "b",
        sourceColumn: "c",
        lookupSchema: "d",
        lookupTable: "e",
        codeColumn: "f",
        labelColumn: "g",
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it.each([
    ["invalid_request", 400],
    ["idempotency_key_required", 400],
    ["identifier_invalid", 400],
    ["source_not_found", 404],
    ["verification_not_found", 404],
    ["decode_not_found", 404],
    ["version_conflict", 409],
    ["idempotency_conflict", 409],
    ["source_not_full_admission", 409],
    ["target_unverified", 409],
    ["verification_expired", 410],
    ["integrity_failure", 500],
    ["source_unavailable", 502],
    ["confirmed_decodes_unavailable", 503],
  ] as const)("keeps confirmed-decode code %s only in transport error.data", async (code, status) => {
    const body = { error: "fixed text", code, request_id: "req" };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), { status, headers: { "Cache-Control": "no-store" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new AkumaClient(new HttpClient({ baseUrl: "https://example.test", apiKey: "test" }));
      await expect(
        client.confirmConfirmedDecode("s1", { verificationId: "v", expectedActiveVersion: 0, idempotencyKey: "key" }),
      ).rejects.toMatchObject({ status, code: undefined, data: body });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://example.test/v1/akuma/sources/s1/confirmed-decodes/confirm");
      expect(new Headers(init.headers).get("Idempotency-Key")).toBe("key");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const oversizedAbstainedReplay = {
    status: "abstained",
    result: {
      sql: "",
      warnings: [
        // buildAkumaOversizedReplayPlaceholderWithSQL("abstained", "", 1048577):
        // one byte over the 1 MiB replay cap.
        "result too large for idempotent replay (1048577 bytes > 1048576-byte cap); the original consume returned the full result, but replays preserve only the SQL — re-execute it directly to recover the rows.",
      ],
    },
  };

  it("accepts the warning-only oversized abstained replay placeholder", async () => {
    const result = await interactive(oversizedAbstainedReplay);
    expect(result.status).toBe("abstained");
    expect(result.result).toEqual(oversizedAbstainedReplay.result);
    expect(result.confirmedSemantics).toBeUndefined();
    expect(result.driftedSemantics).toBeUndefined();
    const nulled = await interactive({ status: "abstained", result: null, confirmedSemantics: [], driftedSemantics: [] });
    expect(nulled.result).toBeUndefined();
  });

  it.each([
    { status: "abstained", result: { sql: "SELECT 1" } },
    { status: "abstained", result: { sql: "SELECT 1", warnings: ["too large"] } },
    { status: "abstained", result: { sql: "", warnings: ["too large"], rows: [{ n: 1 }] } },
    { status: "abstained", result: { sql: "", warnings: ["too large"], columns: ["n"] } },
    { status: "abstained", result: { sql: "", warnings: ["too large"], explanation: "counts orders" } },
    { status: "abstained", result: { sql: "", warnings: ["too large"], tables: ["orders"] } },
    { status: "abstained", result: { sql: "" } },
    { status: "abstained", result: { sql: "", warnings: [] } },
    { status: "abstained", result: { sql: "", warnings: [""] } },
    { status: "abstained", result: "SELECT 1" },
    { status: "abstained", confirmedSemantics: [semantic], driftedSemantics: [] },
    { status: "abstained", clarification: { clarificationToken: "t" } },
    { status: "abstained", provenance: { provenanceFidelity: "full" } },
    // R3: the placeholder is exactly {sql: "", warnings: [...]}; clarification
    // and provenance are refused even when null.
    { status: "abstained", result: { sql: "", warnings: ["w"], answer: "leaked" } },
    { status: "abstained", result: { SQL: "SELECT 1", sql: "", warnings: ["w"] } },
    { status: "abstained", result: { sql: "", warnings: ["w"], error: "" } },
    { status: "abstained", result: { warnings: ["w"] } },
    { status: "abstained", result: { sql: null, warnings: ["w"] } },
    { status: "abstained", result: { sql: "", warnings: [null] } },
    { status: "abstained", clarification: null },
    { status: "abstained", provenance: null },
  ])("rejects an answer-bearing or claim-bearing abstained envelope (%j)", async (body) => {
    await expect(interactive(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects a confirmed claim on a rejected envelope", async () => {
    const rejected = { status: "rejected", result: { sql: "", error: "refused" } };
    await expect(interactive({ ...rejected, confirmedSemantics: [semantic], driftedSemantics: [] })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
    const empty = await interactive({ ...rejected, confirmedSemantics: [], driftedSemantics: [] });
    expect(empty.confirmedSemantics).toEqual([]);
  });

  const checkRequest = {
    sourceSchema: "a",
    sourceTable: "b",
    sourceColumn: "c",
    lookupSchema: "d",
    lookupTable: "e",
    codeColumn: "f",
    labelColumn: "g",
  };
  const check = (body: unknown) =>
    new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient).checkConfirmedDecode("s1", checkRequest);
  const compatibleCheck = {
    verdict: "DataCompatible",
    verificationId: "ver1",
    expiresAt: "2026-12-01T00:15:00Z",
    expectedActiveVersion: 0,
    target: decodeTarget,
    preview: { categoryOrScope: null, codeToMeaning: { A: "Active" } },
    warnings: [],
    checks: [],
    digests,
  };

  it("allows extending both public interfaces and treats undefined request fields as omitted", async () => {
    interface Saved extends AkumaCheckConfirmedDecodeRequest { id: string }
    interface Bound extends AkumaConfirmedDecodeTarget { id: string }
    const saved: Saved = { ...checkRequest, id: "s1", scopeColumn: undefined, kind: undefined };
    const bound: Bound = { ...decodeTarget, id: "t1" };
    const { id, ...request } = saved;
    const post = vi.fn().mockResolvedValue(compatibleCheck);
    const client = new AkumaClient({ post } as unknown as HttpClient);
    expect((await client.checkConfirmedDecode(id, request)).verdict).toBe("DataCompatible");
    expect(JSON.parse(JSON.stringify(post.mock.calls[0][1]))).toEqual(checkRequest);
    expect(bound.sourceTable).toBe(decodeTarget.sourceTable);
    await client.checkConfirmedDecode(id, { ...request, scopeColumn: "", categoryOrScope: null });
    for (const value of [{}, null]) {
      await expect(client.checkConfirmedDecode(id, { ...request, codeToMeaning: value } as AkumaCheckConfirmedDecodeRequest))
        .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(post).toHaveBeenCalledTimes(2);
    for (const invalid of [{ ...decodeTarget, kind: undefined }, { ...decodeTarget, scopeColumn: undefined }]) {
      await expect(check({ ...compatibleCheck, target: invalid })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("enforces the inline and lookup limits on Check and List", async () => {
    const inline = { kind: "inline_dictionary", sourceSchema: "a", sourceTable: "b", sourceColumn: "c" } as const;
    for (const [target, limit] of [[inline, 100], [decodeTarget, 250]] as const) {
      const pairs = Object.fromEntries(Array.from({ length: limit }, (_, i) => [String(i), "Active"]));
      const preview = { categoryOrScope: null, codeToMeaning: pairs };
      const body = { ...compatibleCheck, target, preview };
      const active = [{ id: "c", version: 1, confirmedAt: "now", target, selection: preview, digests }];
      const post = vi.fn().mockResolvedValue(body);
      const get = vi.fn().mockResolvedValue({ active, drifted: [] });
      const client = new AkumaClient({ post, get } as unknown as HttpClient);
      const request = target === inline ? { ...inline, codeToMeaning: pairs } : checkRequest;
      expect(await client.checkConfirmedDecode("s1", request)).toEqual(body);
      expect((await client.listConfirmedDecodes("s1")).active).toEqual(active);
      pairs.extra = "Extra";
      if (target === inline) {
        await expect(client.checkConfirmedDecode("s1", request)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(post).toHaveBeenCalledTimes(1);
      }
      for (const invalid of [pairs, {}]) {
        preview.codeToMeaning = invalid;
        await expect(check(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        await expect(client.listConfirmedDecodes("s1")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      }
    }
  });

  it("checks and lists inline dictionaries without lookup fields", async () => {
    const target = { kind: "inline_dictionary", sourceSchema: "a", sourceTable: "b", sourceColumn: "c" } as const;
    const req = { ...target, codeToMeaning: { A: "Active" } };
    const warnings = [{ code: "unused_declared_codes", unusedDeclaredCodeCount: 1 }];
    const body = { ...compatibleCheck, target, warnings };
    const post = vi.fn().mockResolvedValue(body);
    const active = [{ id: "c", version: 1, confirmedAt: "now", target, selection: body.preview, digests }];
    const get = vi.fn().mockResolvedValue({ active, drifted: [] });
    const client = new AkumaClient({ post, get } as unknown as HttpClient);
    expect(await client.checkConfirmedDecode("s1", req)).toEqual(body);
    expect(post).toHaveBeenCalledWith("/v1/akuma/sources/s1/confirmed-decodes/check", req);
    expect((await client.listConfirmedDecodes("s1")).active).toEqual(active);
    for (const bad of [{ ...req, lookupSchema: "s" }, { ...req, codeToMeaning: {} }, { ...req, kind: "lookup_table" },
      { ...req, codeToMeaning: { A: "\u0085" } }, { ...req, codeToMeaning: { "\u0085": "Active" } }]) {
      await expect(client.checkConfirmedDecode("s1", bad as typeof req)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    for (const key of ["lookupSchema", "lookupTable", "codeColumn", "labelColumn", "scopeColumn", "categoryOrScope"]) {
      for (const value of ["", null]) {
        await expect(client.checkConfirmedDecode("s1", { ...req, [key]: value })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      }
    }
    expect(post).toHaveBeenCalledTimes(1);
    await client.checkConfirmedDecode("s1", { ...req, scopeColumn: undefined, categoryOrScope: undefined });
    for (const bad of [
      { target: { ...target, scopeColumn: "s" } },
      { target: { ...target, categoryOrScope: null } },
      { target: { ...target, categoryOrScope: "x" } },
      { preview: { ...body.preview, codeToMeaning: { A: "\u0085" } } },
      { warnings: [{ ...warnings[0], unusedDeclaredCodeCount: 0 }] },
    ]) {
      await expect(check({ ...body, ...bad })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it.each(["proven_inline_case", "proven_inline_case_and_literal"])("keeps %s proofs", async (proofKind) => {
    const confirmedSemantics = [{ ...semantic, proofKind }];
    const result = await interactive({ status: "completed", result: { sql: "SELECT 1" }, confirmedSemantics, driftedSemantics: [] });
    expect(result.confirmedSemantics).toEqual(confirmedSemantics);
  });

  it("preserves an explicit expectedActiveVersion 0 and an empty failedCheck", async () => {
    const compatible = await check(compatibleCheck);
    if (!isAkumaCheckDataCompatible(compatible)) throw new Error("narrowing");
    expect(compatible.expectedActiveVersion).toBe(0);
    expect(compatible.warnings).toEqual([]);
    const refused = await check({ verdict: "Inconclusive", reason: "verification_error", failedCheck: "", checks: [] });
    if (!isAkumaCheckRefused(refused)) throw new Error("narrowing");
    expect(refused.failedCheck).toBe("");
  });

  it.each([
    without(compatibleCheck, "expectedActiveVersion"),
    { ...compatibleCheck, expectedActiveVersion: null },
    { ...compatibleCheck, expectedActiveVersion: false },
    { ...compatibleCheck, expectedActiveVersion: -1 },
    { ...compatibleCheck, verificationId: " " },
    { ...compatibleCheck, expiresAt: "" },
    { ...compatibleCheck, warnings: undefined },
    { ...compatibleCheck, checks: undefined },
    { ...compatibleCheck, target: { ...decodeTarget, labelColumn: "" } },
    { ...compatibleCheck, preview: { categoryOrScope: null } },
    { ...compatibleCheck, preview: { categoryOrScope: 7, codeToMeaning: {} } },
    { ...compatibleCheck, digests: { ...digests, targetBindingDigest: undefined } },
    { verdict: "Contradicted" },
    { verdict: "Contradicted", reason: "", failedCheck: "label_agreement", checks: [] },
    { verdict: "Contradicted", reason: "label_mismatch", checks: [] },
    { verdict: "Inconclusive", reason: "verification_error", failedCheck: "" },
    // R3: nested records are complete.
    { ...compatibleCheck, preview: { codeToMeaning: { A: "Active" } } },
    { ...compatibleCheck, checks: [{}] },
    { ...compatibleCheck, checks: [{ name: "n", outcome: "passed", reason: "passed" }] },
    { ...compatibleCheck, checks: [{ name: " ", outcome: "passed", reason: "passed", truncated: false }] },
    { ...compatibleCheck, checks: [{ name: "n", outcome: "", reason: "passed", truncated: false }] },
    { ...compatibleCheck, checks: [{ name: "n", outcome: "passed", reason: "", truncated: false }] },
    { ...compatibleCheck, warnings: [null] },
    { ...compatibleCheck, warnings: [{}] },
    { ...compatibleCheck, warnings: [{ code: "c", alternateLabelColumns: [null] }] },
    { ...compatibleCheck, warnings: [{ code: "c", competingScopeCount: -1 }] },
    { ...compatibleCheck, warnings: [{ code: "c", competingScopeCount: true }] },
    { ...compatibleCheck, warnings: [{ code: "c", competingScopeCount: 1.5 }] },
    { verdict: "Contradicted", reason: "label_mismatch", failedCheck: "x", checks: [{}] },
    { verdict: "Contradicted", reason: "label_mismatch", failedCheck: "x", checks: [], target: { sourceSchema: "public" } },
    { verdict: "Deferred", checks: [{}] },
    // A present refusal target is complete, never null.
    { verdict: "Contradicted", reason: "label_mismatch", failedCheck: "x", checks: [], target: null },
    // Warning members, when present, are wire-real: a count of at least 1 and a
    // non-null array.
    { ...compatibleCheck, warnings: [{ code: "rival_scan_passing", competingScopeCount: 0 }] },
    { ...compatibleCheck, warnings: [{ code: "rival_scan_passing", competingScopeCount: null }] },
    { ...compatibleCheck, warnings: [{ code: "rival_scan_passing", alternateLabelColumns: null }] },
    // Present optional metadata is a string.
    { ...compatibleCheck, target: { ...decodeTarget, scopeColumn: 7 } },
    { ...compatibleCheck, target: { ...decodeTarget, scopeColumn: null } },
    { ...compatibleCheck, digests: { ...digests, lookupDataSha256: 7 } },
    { ...compatibleCheck, digests: { ...digests, promotionRecordDigest: null } },
  ])("rejects an incomplete check verdict (%j)", async (body) => {
    await expect(check(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("keeps complete check and warning entries and a complete refusal target", async () => {
    const entry = { name: "label_agreement", outcome: "passed", reason: "passed", truncated: true };
    const warning = { code: "rival_scan_passing", alternateLabelColumns: ["name"], competingScopeCount: 1 };
    const compatible = await check({ ...compatibleCheck, checks: [entry], warnings: [warning] });
    if (!isAkumaCheckDataCompatible(compatible)) throw new Error("narrowing");
    expect(compatible.checks).toEqual([entry]);
    expect(compatible.warnings).toEqual([warning]);
    const refused = await check({ verdict: "Contradicted", reason: "label_mismatch", failedCheck: "label_agreement", checks: [entry], target: decodeTarget });
    if (!isAkumaCheckRefused(refused)) throw new Error("narrowing");
    expect(refused.target).toEqual(decodeTarget);
  });

  it("narrows an unknown verdict to the never-confirmable branch", async () => {
    const deferred: import("../index").AkumaCheckConfirmedDecodeResponse = await check({ verdict: "Deferred" });
    expect(deferred).toEqual({ verdict: "Deferred", checks: [] });
    expect(isAkumaCheckDataCompatible(deferred)).toBe(false);
    expect(isAkumaCheckRefused(deferred)).toBe(false);
    if (isAkumaCheckDataCompatible(deferred)) {
      expect(deferred.verificationId).toBeDefined();
    } else if (isAkumaCheckRefused(deferred)) {
      expect(deferred.reason).toBeDefined();
    } else {
      const unknown: import("../index").AkumaCheckConfirmedDecodeUnknownResponse = deferred;
      expect(unknown.verdict).toBe("Deferred");
      expect(unknown.checks).toEqual([]);
      // @ts-expect-error an unknown verdict carries no refusal reason.
      expect(deferred.reason).toBeUndefined();
    }
    if (deferred.verdict === "DataCompatible") {
      // @ts-expect-error a bare verdict comparison cannot rule out the unknown branch.
      expect(deferred.verificationId).toBeDefined();
    }
  });

  it("rejects an empty verificationId before any request", async () => {
    const request = vi.fn();
    const client = new AkumaClient({ request } as unknown as HttpClient);
    for (const verificationId of ["", "  "]) {
      await expect(
        client.confirmConfirmedDecode("s1", { verificationId, expectedActiveVersion: 0, idempotencyKey: "k" }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("preserves an empty list and rejects incomplete list bodies", async () => {
    const list = (body: unknown) =>
      new AkumaClient({ get: vi.fn().mockResolvedValue(body) } as unknown as HttpClient).listConfirmedDecodes("s1");
    expect(await list({ active: [], drifted: [] })).toEqual({ active: [], drifted: [] });
    const activeEntry = {
      id: "d1",
      version: 1,
      confirmedAt: "2026-12-01T00:00:00Z",
      target: decodeTarget,
      selection: { categoryOrScope: null, codeToMeaning: { A: "Active" } },
      digests,
    };
    for (const body of [
      {},
      { active: [] },
      { drifted: [] },
      { active: null, drifted: [] },
      { active: [{ id: "d1" }], drifted: [] },
      { active: [{ ...activeEntry, version: 0 }], drifted: [] },
      { active: [{ ...activeEntry, digests: {} }], drifted: [] },
      { active: [{ ...activeEntry, selection: { codeToMeaning: { A: "Active" } } }], drifted: [] },
      { active: [], drifted: [{}] },
      { active: [{ ...activeEntry, digests: { ...digests, lookupDataSha256: 7 } }], drifted: [] },
      { active: [{ ...activeEntry, target: { ...decodeTarget, scopeColumn: 7 } }], drifted: [] },
    ]) {
      await expect(list(body)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it.each([
    {},
    { confirmedDecode: {} },
    { confirmedDecode: { ...summary(false).confirmedDecode, id: "" } },
    { confirmedDecode: { ...summary(false).confirmedDecode, version: 0 } },
    { confirmedDecode: { ...summary(false).confirmedDecode, supersededVersion: 0 } },
    { confirmedDecode: { ...summary(false).confirmedDecode, replayed: "no" } },
    { confirmedDecode: { ...summary(false).confirmedDecode, target: { sourceSchema: "public" } } },
    { confirmedDecode: { ...summary(false).confirmedDecode, digests: { evidenceDigest: "e" } } },
    // R3: replayed and supersededVersion are required wire keys.
    { confirmedDecode: without(summary(false).confirmedDecode, "replayed") },
    { confirmedDecode: without(summary(false).confirmedDecode, "supersededVersion") },
    { confirmedDecode: { ...summary(false).confirmedDecode, replayed: null } },
    { confirmedDecode: { ...summary(false).confirmedDecode, supersededVersion: true } },
    { confirmedDecode: { ...summary(false).confirmedDecode, supersededVersion: 1.5 } },
    // Present optional metadata is a string.
    { confirmedDecode: { ...summary(false).confirmedDecode, endedAt: 1764633600 } },
    { confirmedDecode: { ...summary(false).confirmedDecode, endReason: null } },
    { confirmedDecode: { ...summary(false).confirmedDecode, digests: { ...digests, promotionRecordDigest: 7 } } },
  ])("rejects an incomplete confirm or revoke body (%j)", async (body) => {
    const client = new AkumaClient({
      request: vi.fn().mockResolvedValue(body),
      post: vi.fn().mockResolvedValue(body),
    } as unknown as HttpClient);
    await expect(
      client.confirmConfirmedDecode("s1", { verificationId: "v", expectedActiveVersion: 0, idempotencyKey: "k" }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(client.revokeConfirmedDecode("s1", "d1", { expectedActiveVersion: 1 })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("preserves supersededVersion null and a superseded version on mutation bodies", async () => {
    const superseding = { confirmedDecode: { ...summary(true).confirmedDecode, version: 2, supersededVersion: 1 } };
    const client = new AkumaClient({
      request: vi.fn().mockResolvedValueOnce(summary(false)).mockResolvedValueOnce(superseding),
    } as unknown as HttpClient);
    const request = { verificationId: "v", expectedActiveVersion: 1, idempotencyKey: "k" };
    const first = await client.confirmConfirmedDecode("s1", request);
    expect(first.confirmedDecode.supersededVersion).toBeNull();
    expect(first.confirmedDecode.replayed).toBe(false);
    const second = await client.confirmConfirmedDecode("s1", request);
    expect(second.confirmedDecode.supersededVersion).toBe(1);
    expect(second.confirmedDecode.replayed).toBe(true);
    const ended = { confirmedDecode: { ...summary(false).confirmedDecode, endedAt: "2026-12-02T00:00:00Z", endReason: "revoked" } };
    const revoked = await new AkumaClient({ post: vi.fn().mockResolvedValue(ended) } as unknown as HttpClient).revokeConfirmedDecode(
      "s1",
      "d1",
      { expectedActiveVersion: 1 },
    );
    expect(revoked.confirmedDecode.endedAt).toBe("2026-12-02T00:00:00Z");
    expect(revoked.confirmedDecode.endReason).toBe("revoked");
  });
});

describe("Akuma tenant scoping", () => {
  const input = { mode: "column_scope", tenantColumn: "org_id", tenantValueType: "text" } as const;
  const now = "2026-01-02T00:00:00Z";
  const policy = {
    ...input, sourceId: "s", policyRevision: 2, createdAt: now, updatedAt: now,
    rlsSessionSetting: null, tenantSchemaPrefix: null,
    allowedTables: [], sharedReferenceTables: [], sharedReferenceSchemas: [],
  };
  const token = { sourceId: "s", policyRevision: 2, token: "kzt_v1.example", mode: input.mode, expiresAt: now };
  const question = {
    promptSha256: "a", count: 1, distinctTenantCount: 1, reason: "tenant_scope_unproven",
    scoped: true, lastSeenAt: now, samplePrompt: null,
  };
  const unanswered = {
    sourceId: "s", window: "24h", totalUnanswered: 2,
    questions: [question, { ...question, promptSha256: "b", scoped: false, distinctTenantCount: 0, samplePrompt: "Sales?" }],
  };
  const receipt = {
    mode: "column_ast", verified: true, scopedTables: 1, sharedReferenceTables: 0,
    rlsArmed: false, checker: "sql_parser_pg+db_txn",
  };
  const completed = { status: "completed", result: { sql: "select 1" }, tenantScope: receipt };
  const refusal = { status: "abstained", code: "tenant_scope_unproven" };
  const interactive = (body: unknown) =>
    new AkumaClient({ post: vi.fn().mockResolvedValue(body) } as unknown as HttpClient)
      .queryInteractive({ dialect: "postgres", prompt: "Sales?" });

  it("encodes the source and filters, sends only inputs and handles 204", async () => {
    const base = "https://example.test/v1/akuma/sources/s%25/";
    const fetchMock = vi.fn();
    for (const body of [policy, policy, token, unanswered]) fetchMock.mockResolvedValueOnce(Response.json(body));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new AkumaClient(new HttpClient({ baseUrl: "https://example.test" }));
      expect(await client.getTenantPolicy("s%")).toEqual(policy);
      expect(await client.upsertTenantPolicy("s%", input)).toEqual(policy);
      expect(await client.mintTenantToken("s%", { tenantValue: "a", ttlSeconds: 60 })).toEqual(token);
      const result = await client.listUnansweredQuestions("s%", { window: "24h", scope: "all", limit: 100 });
      expect(result.questions.map((q) => q.samplePrompt)).toEqual([null, "Sales?"]);
      await expect(client.deleteTenantPolicy("s%")).resolves.toBeUndefined();
      expect(fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.body])).toEqual([
        ["GET", base + "tenant-policy", undefined],
        ["PUT", base + "tenant-policy", JSON.stringify(input)],
        ["POST", base + "tenant-tokens", '{"tenantValue":"a","ttlSeconds":60}'],
        ["GET", base + "unanswered-questions?window=24h&scope=all&limit=100", undefined],
        ["DELETE", base + "tenant-policy", undefined],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects tenant policy deletes without an empty 204 response", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new AkumaClient(new HttpClient({ baseUrl: "https://example.test" }));
      for (const response of [
        Response.json({ error: "not deleted" }),
        new Response(null, { status: 200 }),
        // Fetch forbids constructing a 204 with a body. Simulate a malformed transport.
        Object.defineProperty(new Response(" "), "status", { value: 204 }),
      ]) {
        fetchMock.mockResolvedValueOnce(response);
        await expect(client.deleteTenantPolicy("s")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("supports schemas, the maximum TTL and server defaults", async () => {
    const schema = { mode: "schema_per_tenant", tenantSchemaPrefix: "org_", sharedReferenceSchemas: ["ref"] } as const;
    const response = { ...policy, ...schema, tenantColumn: null, tenantValueType: null };
    const http = {
      request: vi.fn().mockResolvedValue(response), get: vi.fn().mockResolvedValue(unanswered),
      post: vi.fn().mockResolvedValue({ ...token, mode: schema.mode }),
    };
    const client = new AkumaClient(http as unknown as HttpClient);
    await expect(client.upsertTenantPolicy("s", { ...schema, sharedReferenceSchemas: ["ref"] })).resolves.toEqual(response);
    await client.mintTenantToken("s", { tenantSchema: "org_a", ttlSeconds: 86400 });
    await client.listUnansweredQuestions("s");
    expect(http.get).toHaveBeenCalledWith("/v1/akuma/sources/s/unanswered-questions");
  });

  it("refuses invalid inputs before HTTP", async () => {
    const http = { get: vi.fn(), post: vi.fn(), request: vi.fn() };
    const client = new AkumaClient(http as unknown as HttpClient);
    const invalid = { code: "INVALID_REQUEST" };
    for (const id of ["", ".", "..", " x", "x y", "s/1", "s?", "s#", "s\t"]) {
      await expect(client.getTenantPolicy(id)).rejects.toMatchObject(invalid);
      await expect(client.deleteTenantPolicy(id)).rejects.toMatchObject(invalid);
    }
    for (const bad of [
      null, {}, { mode: "other" }, { ...input, tenantColumn: " " }, { ...input, tenantValueType: "int" },
      { ...input, tenantSchemaPrefix: "s" }, { ...input, sharedReferenceSchemas: ["ref"] },
      { ...input, allowedTables: Array.from({ length: 101 }, (_, i) => "public.t" + i) },
      { ...input, allowedTables: ["public.t", "public.t"] },
      { ...input, sharedReferenceTables: ["public.t", "public.t"] },
      { mode: "schema_per_tenant", sharedReferenceSchemas: ["ref", "ref"] },
      { ...input, sharedReferenceTables: [" "] }, { ...input, sharedReferenceTables: null },
      ...[{ tenantColumn: "x" }, { tenantValueType: "text" }, { rlsSessionSetting: "app.org" },
        { allowedTables: ["public.x"] }, { sharedReferenceTables: ["public.x"] }, { sharedReferenceSchemas: [1] }]
        .map((fields) => ({ mode: "schema_per_tenant", ...fields })),
    ]) await expect(client.upsertTenantPolicy("s", bad as never)).rejects.toMatchObject(invalid);
    for (const bad of [
      {}, { tenantValue: "a", tenantSchema: "b" }, { tenantSchema: " " }, { tenantValue: 1 },
      ...[0, 59, 86401, 61.5, "60", true, null].map((ttlSeconds) => ({ tenantValue: "a", ttlSeconds })),
    ]) await expect(client.mintTenantToken("s", bad as never)).rejects.toMatchObject(invalid);
    for (const bad of [{ window: "1d" }, { scope: "owner" }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: true }]) {
      await expect(client.listUnansweredQuestions("s", bad as never)).rejects.toMatchObject(invalid);
    }
    for (const mock of Object.values(http)) expect(mock).not.toHaveBeenCalled();
  });

  it("requires typed policy, token, and question fields including nullable samplePrompt", async () => {
    const get = vi.fn(), post = vi.fn();
    const client = new AkumaClient({ get, post } as unknown as HttpClient);
    const invalid = { code: "INVALID_RESPONSE" };
    const schemaPolicy = { ...policy, mode: "schema_per_tenant", tenantColumn: null, tenantValueType: null };
    for (const bad of [without(policy, "updatedAt"), { ...policy, policyRevision: 0 },
      without(schemaPolicy, "tenantColumn"), without(schemaPolicy, "tenantValueType"),
      without(policy, "rlsSessionSetting"), without(policy, "tenantSchemaPrefix"),
      { ...policy, allowedTables: null }, { ...policy, tenantValueType: null }]) {
      get.mockResolvedValueOnce(bad);
      await expect(client.getTenantPolicy("s")).rejects.toMatchObject(invalid);
    }
    for (const bad of [without(token, "token"), { ...token, token: "other.example" },
      { ...token, mode: "other" }, { ...token, policyRevision: true }]) {
      post.mockResolvedValueOnce(bad);
      await expect(client.mintTenantToken("s", { tenantValue: "a" })).rejects.toMatchObject(invalid);
    }
    get.mockResolvedValueOnce({ ...unanswered, questions: [{ ...question, scoped: false }] });
    expect((await client.listUnansweredQuestions("s")).questions[0].samplePrompt).toBeNull();
    for (const bad of [without(unanswered, "questions"), { ...unanswered, totalUnanswered: -1 },
      ...[without(question, "samplePrompt"), { ...question, samplePrompt: 1 }, { ...question, scoped: 0 },
        { ...question, samplePrompt: "Sales?" },
        { ...question, distinctTenantCount: -1 }].map((q) => ({ ...unanswered, questions: [q] }))]) {
      get.mockResolvedValueOnce(bad);
      await expect(client.listUnansweredQuestions("s")).rejects.toMatchObject(invalid);
    }
  });

  it("accepts only verified receipts on completed queries and string codes", async () => {
    expect((await interactive(completed)).tenantScope).toEqual(receipt);
    expect((await interactive(refusal)).code).toBe("tenant_scope_unproven");
    expect((await interactive({ status: "unmatched", code: "no_match" })).code).toBe("no_match");
    const armed = { ...receipt, mode: "column_ast_and_rls", rlsArmed: true };
    expect((await interactive({ ...completed, tenantScope: armed })).tenantScope).toEqual(armed);
    const mysql = { ...receipt, checker: "sql_parser_mysql" };
    for (const mode of ["column_ast", "schema_per_tenant"]) {
      expect((await interactive({ ...completed, tenantScope: { ...mysql, mode } })).tenantScope).toEqual({ ...mysql, mode });
    }
    const clarification = { clarificationToken: "t", question: "Which?", expiresAt: now,
      options: [{ id: "1", label: "a" }, { id: "2", label: "b" }] };
    for (const bad of [
      { ...completed, tenantScope: { ...mysql, rlsArmed: true } },
      { ...completed, tenantScope: { ...mysql, mode: "column_ast_and_rls" } },
      { ...completed, tenantScope: { ...mysql, mode: "column_ast_and_rls", rlsArmed: true } },
      { ...completed, tenantScope: { ...mysql, checker: "sql_parser_mysql+db_txn" } },
      { ...without(completed, "tenantScope"), code: refusal.code },
      { ...completed, code: refusal.code }, { ...completed, code: "other" },
      { ...completed, tenantScope: { ...armed, rlsArmed: false } },
      { ...completed, tenantScope: { ...armed, checker: "sql_parser_pg" } },
      { ...completed, tenantScope: { ...armed, mode: "column_ast" } },
      { ...completed, tenantScope: { ...armed, mode: "schema_per_tenant" } },
      { ...refusal, tenantScope: receipt }, { status: "needs_clarification", clarification, tenantScope: receipt },
      { ...refusal, code: null }, { ...refusal, code: 1 },
      ...[null, without(receipt, "rlsArmed"), ...[{ mode: "other" }, { checker: "other" }, { verified: false },
        { verified: 1 }, { scopedTables: -1 }, { sharedReferenceTables: 1.5 }, { rlsArmed: 0 }]
        .map((fields) => ({ ...receipt, ...fields }))].map((tenantScope) => ({ ...completed, tenantScope })),
    ]) await expect(interactive(bad)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

describe("owner source operations", () => {
  it("uses the source route, preserves false and zero, and requires empty deletes", async () => {
    const request = vi.fn().mockResolvedValue({});
    const deleteNoContent = vi.fn();
    const client = new AkumaClient({ request, deleteNoContent } as unknown as HttpClient);
    const base = "/v1/akuma/sources/src";
    const curation = { entityKind: "column" as const, entityName: "orders.cost", excludedFromQueries: true };
    const alert = { name: "Daily", targetType: "verified_query", savedQueryId: "q", schedule: "daily",
      conditionType: "threshold_gt", thresholdValue: 0, cooldownMinutes: 0, endpointId: "web" } as const;
    await client.listCuration("src");
    await client.upsertCurationRule("src", curation);
    await client.listSavedQueries("src");
    await client.createSavedQuery("src", { name: "Total", sql: "SELECT 1" });
    await client.updateSavedQuery("src", "q", { favorite: false });
    await client.verifySavedQuery("src", "q", { expectedSqlDigest: "digest" });
    await client.runSavedQuery("src", "q", { requireVerified: true });
    await client.unverifySavedQuery("src", "q");
    await client.listAlerts("src");
    await client.createAlert("src", alert);
    await client.updateAlert("src", "a", { status: "paused" });
    await client.listAlertEvents("src", "a");
    request.mockResolvedValueOnce({ status: "dry_run", matched: false });
    expect((await client.evaluateAlert("src", "a", { dryRun: true })).matched).toBe(false);
    expect(request.mock.calls).toEqual([
      ["GET", base + "/curation"], ["PUT", base + "/curation", curation],
      ["GET", base + "/saved-queries"], ["POST", base + "/saved-queries", { name: "Total", sql: "SELECT 1" }],
      ["PATCH", base + "/saved-queries/q", { favorite: false }],
      ["POST", base + "/saved-queries/q/verify", { expectedSqlDigest: "digest" }],
      ["POST", base + "/saved-queries/q/run", { requireVerified: true }],
      ["POST", base + "/saved-queries/q/unverify"],
      ["GET", base + "/alerts"], ["POST", base + "/alerts", alert],
      ["PATCH", base + "/alerts/a", { status: "paused" }], ["GET", base + "/alerts/a/events"],
      ["POST", base + "/alerts/a/evaluate", { dryRun: true }],
    ]);
    await client.deleteCurationRule("src", "c");
    await client.deleteSavedQuery("src", "q");
    await client.deleteAlert("src", "a");
    await expect(client.deleteAlert("src", "..")).rejects.toBeInstanceOf(KaizenError);
    expect(deleteNoContent.mock.calls).toEqual([[base + "/curation/c"], [base + "/saved-queries/q"], [base + "/alerts/a"]]);
  });
});

describe("executeVerified", () => {
  const kai = new AkumaClient({} as HttpClient);
  const sql = "SELECT 1 AS id";
  const scope = {
    mode: "column_ast", checker: "sql_parser_pg", verified: true,
    rlsArmed: false, scopedTables: 1, sharedReferenceTables: 0,
  } as const;
  // One terminator and outer whitespace are dropped before execution.
  const reply = { status: "completed", result: { sql: ` ${sql} ;\n` }, tenantScope: scope } as const;
  const tenantId = "  tenant'  ";
  const timeout = "SELECT pg_catalog.set_config('statement_timeout', $1, true)";
  const rls = "SELECT pg_catalog.set_config($1, $2, true)";

  for (const kind of ["pool", "direct", "callback"]) {
    for (const setting of [undefined, "app.tenant"]) {
      it(kind + " with setting " + setting, async () => {
        const query = vi.fn().mockResolvedValue({ rows: [{ id: 1 }] });
        const client = { query, release: vi.fn() };
        const connect = vi.fn().mockResolvedValue(client);
        const options = { tenantId, rlsSetting: setting, timeoutMs: setting ? 1234 : undefined };
        const rows = await kai.executeVerified(reply,
          kind === "pool" ? { connect } : kind === "direct" ? { query } : run => run(client), options);
        expect(rows).toEqual([{ id: 1 }]);
        expect(query.mock.calls).toEqual([
          ["BEGIN READ ONLY"], [timeout, [setting ? "1234ms" : "5000ms"]],
          ...(setting ? [[rls, [setting, tenantId]]] : []), [sql], ["COMMIT"],
        ]);
        expect(client.release).toHaveBeenCalledTimes(kind === "pool" ? 1 : 0);
      });
    }
  }

  // Shapes of node-postgres objects: all three expose query() and connect().
  it("runs directly on a connected pg.Client", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 1 }], fields: [{ name: "id" }] });
    const connect = vi.fn().mockRejectedValue(new Error("Client has already been connected. You cannot reuse a client."));
    expect(await kai.executeVerified(reply, { query, connect }, { tenantId })).toEqual([{ id: 1 }]);
    expect(connect).not.toHaveBeenCalled();
    expect(query.mock.calls.map(call => call[0])).toEqual(["BEGIN READ ONLY", timeout, sql, "COMMIT"]);
  });

  it("leaves a checked-out pool client under caller ownership", async () => {
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn(),
      connect: vi.fn().mockRejectedValue(new Error("Client has already been connected. You cannot reuse a client.")),
    };
    await kai.executeVerified(reply, client, { tenantId });
    expect(client.connect).not.toHaveBeenCalled();
    expect(client.release).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenLastCalledWith("COMMIT");
  });

  it("checks out one client from a pg.Pool", async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ id: 1 }] }), release: vi.fn() };
    const pool = { query: vi.fn(), connect: vi.fn().mockResolvedValue(client), totalCount: 1 };
    expect(await kai.executeVerified(reply, pool, { tenantId })).toEqual([{ id: 1 }]);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledTimes(4);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("refuses duplicate result columns and rolls back", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ id: 2, total: 1 }], fields: [{ name: "id" }, { name: "total" }, { name: "id" }],
    });
    await expect(kai.executeVerified(reply, { query }, { tenantId }))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE", name: "KaizenError" });
    expect(query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
  });

  it("requires rlsSetting for a reply verified with RLS", async () => {
    const armed = { ...reply, tenantScope: {
      ...scope, mode: "column_ast_and_rls", checker: "sql_parser_pg+db_txn", rlsArmed: true,
    } } as const;
    const query = vi.fn().mockResolvedValue({ rows: [] });
    for (const rlsSetting of [undefined, ""]) {
      await expect(kai.executeVerified(armed, { query }, { tenantId, rlsSetting }))
        .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(query).not.toHaveBeenCalled();
    await kai.executeVerified(armed, { query }, { tenantId, rlsSetting: "app.tenant" });
    expect(query).toHaveBeenCalledWith(rls, ["app.tenant", tenantId]);
  });

  it("reports a release failure only after success", async () => {
    const error = new Error("query failed");
    const releaseError = new Error("release failed");
    const release = vi.fn(() => { throw releaseError; });
    const pool = (query: AkumaPgClientLike["query"]) => ({ connect: async () => ({ query, release }) });
    await expect(kai.executeVerified(reply, pool(vi.fn().mockResolvedValue({ rows: [] })), { tenantId }))
      .rejects.toBe(releaseError);
    await expect(kai.executeVerified(reply, pool(vi.fn().mockRejectedValue(error)), { tenantId }))
      .rejects.toBe(error);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("allows RLS for a schema-scoped reply with shared tables only", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await kai.executeVerified({ ...reply, tenantScope: {
      ...scope, mode: "schema_per_tenant", scopedTables: 0, sharedReferenceTables: 1,
    } }, { query }, { tenantId, timeoutMs: 300000, rlsSetting: "app.tenant" });
    expect(query).toHaveBeenCalledWith(rls, ["app.tenant", tenantId]);
    expect(query).toHaveBeenCalledWith(timeout, ["300000ms"]);
  });

  it.each([false, true])("preserves the query error if rollback fails (%s)", async (fail) => {
    const error = new Error("query failed");
    const rollback = new Error("rollback failed");
    const query = vi.fn(async (text: string) => {
      if (text === sql) throw error;
      if (fail && text === "ROLLBACK") throw rollback;
      return { rows: [] };
    });
    const release = vi.fn();
    await expect(kai.executeVerified(reply, { connect: async () => ({ query, release }) },
      { tenantId })).rejects.toBe(error);
    expect(query.mock.calls).toEqual([["BEGIN READ ONLY"], [timeout, ["5000ms"]], [sql], ["ROLLBACK"]]);
    expect(release).toHaveBeenCalledExactlyOnceWith(fail ? rollback : undefined);
    expect((error as Error & { rollbackError?: unknown }).rollbackError).toBe(fail ? rollback : undefined);
  });

  it("refuses malformed replies and options before acquiring a connection", async () => {
    const connect = vi.fn();
    const refuse = async (r: unknown, options: unknown = { tenantId }) => {
      await expect(kai.executeVerified(r as typeof reply, { connect }, options as { tenantId: string }))
        .rejects.toMatchObject({ code: "INVALID_REQUEST", name: "KaizenError" });
    };
    await refuse(null);
    for (const status of ["abstained", "needs_clarification", "rejected", "unknown"]) {
      await refuse({ ...reply, status });
    }
    for (const patch of [{ verified: false }, { verified: 1 }, { mode: "unknown" }, { checker: "x" },
      { rlsArmed: true }, { mode: "column_ast_and_rls" }, { scopedTables: 0 }, { scopedTables: -1 },
      { scopedTables: 1.5 }, { sharedReferenceTables: -1 }, { sharedReferenceTables: 0.2 }]) {
      await refuse({ ...reply, tenantScope: { ...scope, ...patch } });
    }
    await refuse({ ...reply, tenantScope: undefined });
    await refuse({ ...reply, code: "bad" });
    for (const result of [undefined, { sql: "" }, { sql: " " }, { sql: 1 }, { sql, error: "bad" },
      { sql: ";" }, { sql: sql + ";;" }, { sql: sql + "; ;" }, { sql: "COMMIT; DELETE FROM invoices" },
      { sql: "COMMIT; DELETE FROM invoices;" }, { sql: "SELECT ';' AS id" }]) {
      await refuse({ ...reply, result });
    }
    for (const tenantId of ["", "  ", "a\0b", null, 1]) await refuse(reply, { tenantId });
    for (const timeoutMs of [0, -1, NaN, Infinity, 1.5, 300001, null]) await refuse(reply, { tenantId, timeoutMs });
    for (const rlsSetting of ["app.t';--", "t", "A.b", "a." + "x".repeat(64), "app.t\n"]) {
      await refuse(reply, { tenantId, rlsSetting });
    }
    expect(connect).not.toHaveBeenCalled();
  });

  describe("on MySQL and MariaDB", () => {
    const sql = "SELECT i.id FROM `billing`.`invoices` i WHERE i.tenant_id = CAST('a--b#\"@x' AS BINARY)";
    const mysqlScope = { ...scope, checker: "sql_parser_mysql" } as const;
    const reply = { status: "completed", result: { sql: ` ${sql} ;\n` }, tenantScope: mysqlScope } as const;
    const tenantId = "a--b";
    const servers = {
      mysql: { version: "8.0.46", saved: 0, name: "max_execution_time", limit: "5000", off: "0" },
      mariadb: { version: "11.4.14-MariaDB-log", saved: 0, name: "max_statement_time", limit: "5.000", off: "0" },
    };
    const rows = [{ id: 1 }];
    // A mysql2/promise connection that answers by statement text.
    const connect = (server: { version: unknown; saved: unknown; mode?: string; charset?: string; connection?: string },
      replies: Record<string, unknown> = {}) => {
      const conn = {
        config: {} as Record<string, unknown>, destroy: vi.fn(), release: vi.fn(),
        query: vi.fn(async ({ sql: text }: { sql: string }): Promise<[unknown, unknown]> => {
          if (text in replies) {
            if (replies[text] instanceof Error) throw replies[text];
            return replies[text] as [unknown, unknown];
          }
          if (text === "SELECT VERSION()") return [[{ "VERSION()": server.version }], []];
          if (text.startsWith("SELECT @@")) {
            const client = server.charset ?? "utf8mb4";
            return [[{ mode: server.mode ?? "ANSI_QUOTES,IGNORE_SPACE,NO_BACKSLASH_ESCAPES", client,
              connection: server.connection ?? client, saved: server.saved }], []];
          }
          return text === sql ? [rows, [{ name: "id" }]] : [{ affectedRows: 0 }, undefined];
        }),
      };
      return { conn, texts: () => conn.query.mock.calls.map(([options]) => options.sql) };
    };
    const failure = (message: string, errno?: number) => Object.assign(new Error(message), { errno });
    const sequence = (name: string, limit: string, restored: string) => [
      "SELECT VERSION()", `SELECT @@session.sql_mode, @@character_set_client, @@character_set_connection, @@session.${name}`,
      "SET TRANSACTION READ ONLY", "START TRANSACTION READ ONLY", `SET SESSION ${name} = ${limit}`,
      sql, "ROLLBACK", `SET SESSION ${name} = ${restored}`,
    ];

    for (const [flavor, server] of Object.entries(servers)) {
      for (const kind of ["pool", "direct", "callback"]) {
        it(`${flavor} ${kind}`, async () => {
          const { conn, texts } = connect(server);
          const getConnection = vi.fn().mockResolvedValue(conn);
          expect(await kai.executeVerified(reply,
            kind === "pool" ? { getConnection, query: vi.fn(), destroy: vi.fn() } as never : kind === "direct" ? conn : run => run(conn),
            { tenantId, rlsSetting: kind === "pool" ? "" : undefined })).toEqual(rows);
          expect(texts()).toEqual(sequence(server.name, server.limit, server.off));
          for (const call of conn.query.mock.calls) {
            expect(call).toEqual([{
              sql: call[0].sql, values: [], rowsAsArray: false, nestTables: false, supportBigNumbers: true,
            }]);
          }
          expect(conn.release).toHaveBeenCalledTimes(kind === "pool" ? 1 : 0);
          expect(conn.destroy).not.toHaveBeenCalled();
        });
      }
    }

    it.each([
      ["8.4.3", 900, 1234, "900"], ["8.0.mysql_aurora.3.08.0", 60000, 1234, "1234"], ["9.1.0", "1500", 1500, "1500"],
      ["10.6.20-MariaDB", 0.000001, 1234, "0.000001"], ["5.5.5-10.11.6-MariaDB", 30, 1234, "1.234"],
      ["10.11.6-MariaDB", "2.500000", 60000, "2.500000"], ["12.0.2-MariaDB", 0, 1, "0.001"],
    ])("%s with timeout %s keeps the stricter limit and restores its own", async (version, saved, timeoutMs, limit) => {
      const { conn, texts } = connect({ version, saved });
      await kai.executeVerified(reply, conn, { tenantId, timeoutMs });
      const name = version.includes("MariaDB") ? "max_statement_time" : "max_execution_time";
      expect(texts()).toEqual(sequence(name, limit, String(saved)));
    });

    it("refuses the wrong server, session or driver before opening a transaction", async () => {
      const setup = (text: string) => !text.startsWith("SELECT VERSION") && !text.startsWith("SELECT @@");
      for (const server of [
        ...["5.7.44", "10.5.27-MariaDB", "PostgreSQL 16.4 on aarch64", "", null].map(version => ({ version, saved: 0 })),
        ...["-1", "0.5", "1e3", "", null, "0; DROP TABLE t", "99999999999"].map(saved => ({ version: "8.0.46", saved })),
        ...["-1", "1e-7", ".5", "", null, "0.0000001"].map(saved => ({ version: "11.4.14-MariaDB", saved })),
        ...["ANSI_QUOTES,ORACLE,NO_KEY_OPTIONS", "REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI", "high_not_precedence"]
          .map(mode => ({ version: "11.4.14-MariaDB", saved: 0, mode })),
      ]) {
        const { conn, texts } = connect(server);
        await expect(kai.executeVerified(reply, { getConnection: async () => conn }, { tenantId }))
          .rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(texts().filter(setup)).toEqual([]);
        expect(conn.release).toHaveBeenCalledTimes(1);
        expect(conn.destroy).not.toHaveBeenCalled();
      }
      const accented = { ...reply, result: { sql: "SELECT id FROM t WHERE name = 'é'" } };
      for (const [charset, connection] of [["latin1", "latin1"], ["latin1", "utf8mb4"], ["utf8mb4", "latin1"]]) {
        const latin = connect({ version: "8.0.46", saved: 0, charset, connection });
        await expect(kai.executeVerified(accented, latin.conn, { tenantId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(latin.texts().filter(setup)).toEqual([]);
      }
      // Inside a literal, only the character set matters. != is not negation.
      const text = "SELECT id FROM t WHERE name != 'é || && !'";
      const utf8 = connect({ version: "8.0.46", saved: 0 }, { [text]: [rows, [{ name: "id" }]] });
      expect(await kai.executeVerified({ ...reply, result: { sql: text } }, utf8.conn, { tenantId })).toEqual(rows);

      const { conn } = connect(servers.mysql);
      const getConnection = vi.fn();
      for (const executor of [
        null, {}, { query: conn.query }, { destroy: conn.destroy }, { connect: getConnection, query: conn.query },
        { ...conn, promise: () => conn }, { getConnection, promise: () => conn },
        { ...conn, config: { multipleStatements: true } }, { ...conn, config: { clientFlags: 1 << 16 } },
        { ...conn, config: undefined, connection: { config: { multipleStatements: true } } },
        { ...conn, config: { queryFormat: (text: string) => text } },
        { ...conn, config: undefined, connection: { config: { queryFormat: () => "SELECT 1" } } },
        ...[{ multipleStatements: true }, { clientFlags: 1 << 16 }, { queryFormat: () => "SELECT 1" }]
          .map(connectionConfig => ({ getConnection, pool: { config: { connectionConfig } } })),
      ]) {
        await expect(kai.executeVerified(reply, executor as never, { tenantId }))
          .rejects.toMatchObject({ code: "INVALID_REQUEST", name: "KaizenError" });
      }
      expect(getConnection).not.toHaveBeenCalled();
      expect(conn.query).not.toHaveBeenCalled();
    });

    it("leaves a caller's open transaction untouched", async () => {
      const { conn, texts } = connect(servers.mysql, { "SET TRANSACTION READ ONLY": failure("in progress", 1568) });
      await expect(kai.executeVerified(reply, conn, { tenantId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(texts().at(-1)).toBe("SET TRANSACTION READ ONLY");
      expect(conn.destroy).not.toHaveBeenCalled();
    });

    it("destroys a connection in an unknown state and keeps the first error", async () => {
      const error = failure("query failed", 3024);
      const cleanup = failure("cleanup failed");
      const restore = "SET SESSION max_execution_time = 0";
      const cases: [Record<string, unknown>, Error, unknown, boolean][] = [
        [{ [sql]: error }, error, undefined, false],
        [{ "START TRANSACTION READ ONLY": error }, error, undefined, false],
        [{ "SET SESSION max_execution_time = 5000": error }, error, undefined, false],
        [{ "SET TRANSACTION READ ONLY": error }, error, undefined, true],
        [{ [sql]: error, ROLLBACK: cleanup }, error, cleanup, true],
        [{ [sql]: error, [restore]: cleanup }, error, cleanup, true],
        [{ ROLLBACK: cleanup }, cleanup, undefined, true],
        [{ [restore]: cleanup }, cleanup, undefined, true],
      ];
      for (const [replies, want, rollbackError, destroyed] of cases) {
        Reflect.deleteProperty(error, "rollbackError");
        const { conn, texts } = connect(servers.mysql, replies);
        conn.destroy.mockImplementation(() => { throw new Error("destroy failed"); });
        await expect(kai.executeVerified(reply, { getConnection: async () => conn }, { tenantId })).rejects.toBe(want);
        expect((want as { rollbackError?: unknown }).rollbackError).toBe(rollbackError);
        expect(conn.destroy).toHaveBeenCalledTimes(destroyed ? 1 : 0);
        expect(conn.release).toHaveBeenCalledTimes(destroyed ? 0 : 1);
        if (!destroyed) expect(texts().slice(-2)).toEqual(["ROLLBACK", restore]);
      }
    });

    it("refuses duplicate columns and missing result sets", async () => {
      for (const result of [[[{ id: 2 }], [{ name: "id" }, { name: "id" }]], [{ affectedRows: 0 }, undefined]]) {
        const { conn, texts } = connect(servers.mariadb, { [sql]: result });
        await expect(kai.executeVerified(reply, conn, { tenantId })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        expect(texts().slice(-2)).toEqual(["ROLLBACK", "SET SESSION max_statement_time = 0"]);
        expect(conn.destroy).not.toHaveBeenCalled();
      }
    });

    it("refuses other SQL text, receipts and an RLS setting before any I/O", async () => {
      const getConnection = vi.fn();
      const refuse = (r: unknown, options: object = {}) =>
        expect(kai.executeVerified(r as typeof reply, { getConnection }, { tenantId, ...options }))
          .rejects.toMatchObject({ code: "INVALID_REQUEST", name: "KaizenError" });
      for (const text of ["SELECT 1 -- x", "SELECT 1 # x", "SELECT /*! 1 */ 1", "SELECT 1 /*M! + 1 */", "SELECT \"a\"",
        "SELECT 'a\\' AS id", "SELECT 'a", "SELECT `a", "SELECT `a#b`", "SELECT 1; SELECT 2", "SELECT ';'", "SELECT 1;;",
        "SELECT 1 || 2", "SELECT 1 && 2", "SELECT !1", "SELECT 1 !", "SELECT 1 ! = 2"]) {
        await refuse({ ...reply, result: { sql: text } });
      }
      for (const patch of [{ rlsArmed: true }, { mode: "column_ast_and_rls", rlsArmed: true },
        { checker: "sql_parser_mysql+db_txn" }, { scopedTables: 0 }]) {
        await refuse({ ...reply, tenantScope: { ...mysqlScope, ...patch } });
      }
      for (const rlsSetting of ["app.tenant", " ", null]) await refuse(reply, { rlsSetting });
      for (const options of [{ tenantId: " " }, { timeoutMs: 0 }, { timeoutMs: 300001 }]) await refuse(reply, options);
      expect(getConnection).not.toHaveBeenCalled();
    });
  });
});
