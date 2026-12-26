import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import type { HttpClient } from "../core/http";
import { sha256Hex } from "../core/sha256";
import type { AkumaInteractiveQueryResponse, AkumaTenantTokenRequest, AkumaVerifyTenantSqlRequest } from "../types/akuma";
import contract from "./receipt_contract.json";

// The fixture is shared byte for byte with the server and the other SDKs. Its
// receipts carry no signature, because no SDK can check one.
const UNSIGNED = "A".repeat(43);
type Members = Record<string, unknown>;
type BaseName = keyof typeof contract.bases;

const client = (body: unknown) => {
  const post = vi.fn().mockResolvedValue(body);
  return { post, akuma: new AkumaClient({ post } as unknown as HttpClient) };
};
const parse = (body: unknown) => client(body).akuma.queryInteractive({ dialect: "postgres", prompt: "Rows?" });
const base64url = (text: string, encoding: "utf8" | "latin1" = "utf8") => Buffer.from(text, encoding).toString("base64url");
const receiptOf = (payload: string, encoding?: "latin1") => `kzr_v1.${base64url(payload, encoding)}.${UNSIGNED}`;
const payloadOf = (base: BaseName, changes: Members = {}) => {
  const claims: Members = { ...contract.bases[base].claims, ...changes };
  if (claims.sql === "$sql") claims.sql = createHash("sha256").update(contract.sql).digest("hex");
  if (!("tz" in claims)) return JSON.stringify(claims);
  const { tz, ...rest } = claims; // in its place on the wire
  return JSON.stringify(rest).replace('"sql":', `"tz":${JSON.stringify(tz)},"sql":`);
};

/** A base's reply with some members changed. A null rowBound removes it. */
function envelope(base: BaseName, changes: Members = {}): Members {
  const { checker, rowBound } = contract.bases[base];
  const { sql = contract.sql, ...members } = changes;
  const reply: Members = {
    status: "completed", result: { sql }, rowBound,
    tenantScope: { mode: "column_ast", verified: true, scopedTables: 1, sharedReferenceTables: 0, rlsArmed: false, checker },
    ...members,
  };
  if (reply.rowBound === null) delete reply.rowBound;
  return reply;
}

function run(reply: AkumaInteractiveQueryResponse) {
  const texts: string[] = [];
  const answer = (text: string, values?: readonly unknown[]): Members[] => {
    texts.push(text);
    if (text.includes("'TimeZone'")) return [{ set_config: values?.[0] }];
    if (text === "SELECT VERSION()") return [{ v: "8.0.46" }];
    if (text.startsWith("SELECT @@")) return [{ mode: "", client: "utf8mb4", connection: "utf8mb4", saved: 0 }];
    return text === reply.result?.sql ? [{ id: 1 }] : [];
  };
  const executor = reply.tenantScope?.checker.startsWith("sql_parser_mysql")
    ? { destroy: vi.fn(), query: async ({ sql }: { sql: string }) => [answer(sql), [{ name: "id" }]] as [unknown, unknown] }
    : { end: vi.fn(), query: async (text: string, values?: readonly unknown[]) => ({ rows: answer(text, values), fields: [{ name: "id" }] }) as never };
  return { texts, result: new AkumaClient({} as HttpClient).executeVerifiedResult(reply, executor, { tenantId: "a" }) };
}

/** Gives a receipt to the parser and, on a reply that has none, to the runner. */
async function checkReceipt(base: BaseName, receipt: unknown, reply: Members | undefined, valid: boolean) {
  const parsed = parse({ ...envelope(base, reply), receipt });
  if (valid) expect((await parsed).receipt).toBe(receipt);
  else await expect(parsed).rejects.toMatchObject({ code: "INVALID_RESPONSE", message: "invalid interactive receipt" });
  const held = await parse(envelope(base, reply));
  expect(held).not.toHaveProperty("receipt");
  const { result, texts } = run({ ...held, receipt: receipt as string });
  if (valid && (held.rowBound?.cap ?? 0) <= 1000) {
    expect((await result).rowCount).toBe(1);
  } else {
    await expect(result).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(texts).toEqual([]);
  }
}

describe("receipt", () => {
  it.each(contract.receipts as { name: string; base: BaseName; claims?: Members; reply?: Members; valid: boolean; malformed?: true }[])(
    "$name", async ({ base, claims, reply, valid, malformed }) => {
      const receipt = receiptOf(payloadOf(base, claims));
      if (!malformed) return checkReceipt(base, receipt, reply, valid);
      // The reply is refused with any receipt and with none.
      const body = envelope(base, reply);
      for (const bad of [body, { ...body, receipt }]) {
        await expect(parse(bad)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        const { result, texts } = run(bad as unknown as AkumaInteractiveQueryResponse);
        await expect(result).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(texts).toEqual([]);
      }
    });

  const plain = payloadOf("plain");
  it.each(contract.payloads as { name: string; replace?: [string, string]; latin1?: true; valid: boolean }[])("claims: $name", async ({ replace, latin1, valid }) => {
    if (replace) expect(plain.split(replace[0])).toHaveLength(2);
    const payload = replace ? plain.replace(replace[0], replace[1]) : plain;
    await checkReceipt("plain", receiptOf(payload, latin1 && "latin1"), undefined, valid);
  });

  it("reads claims as UTF-8", async () => {
    await checkReceipt("plain", receiptOf(plain.replace('"jti":"0000', '"jti":"é€😀')), undefined, true);
    await checkReceipt("plain", receiptOf(`\ufeff${plain}`), undefined, false);
  });

  it.each(contract.tokens)("token: $name", ({ token, valid }) =>
    checkReceipt("plain", token.replace("{payload}", base64url(plain)).replace("{signature}", UNSIGNED), undefined, valid));

  it.each(contract.lengths)("$bytes bytes", async ({ bytes, valid }) => {
    let receipt = receiptOf(plain);
    for (let n = 1; receipt.length - "kzr_v1.".length < bytes; n++) receipt = receiptOf(plain.replace('"jti":"', '"jti":"' + "0".repeat(n)));
    expect(receipt.length - "kzr_v1.".length).toBe(bytes);
    await checkReceipt("plain", receipt, undefined, valid);
  });

  it.each([null, 5, ["kzr_v1."], {}])("is not %j", value => checkReceipt("plain", value, undefined, false));
});

describe("scopeSummary", () => {
  it.each(contract.summaries as { name: string; set?: Members; remove?: string; valid: boolean; aggregates?: string[] }[])(
    "$name", async ({ set, remove, valid, aggregates }) => {
      const scopeSummary: Members = { ...contract.summary, ...set };
      if (remove) delete scopeSummary[remove];
      const parsed = parse(envelope("plain", { scopeSummary }));
      if (valid) {
        const reply = await parsed;
        expect(reply.scopeSummary).toEqual({
          ...scopeSummary, units: (scopeSummary.units as Members[]).map((unit, i) => ({ ...unit, aggregate: aggregates?.[i] })),
        });
        expect((await run(reply).result).rowCount).toBe(1);
        return;
      }
      await expect(parsed).rejects.toMatchObject({ code: "INVALID_RESPONSE", message: "invalid interactive scopeSummary" });
      const { result, texts } = run({ ...await parse(envelope("plain")), scopeSummary: scopeSummary as never });
      await expect(result).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(texts).toEqual([]);
    });

  it("keeps every member of a reply with a contract and a time zone", async () => {
    expect((await parse(envelope("plain", { scopeSummary: contract.contractSummary }))).scopeSummary).toEqual(contract.contractSummary);
  });

  it("is an object", async () => {
    for (const scopeSummary of [null, "Reads app.invoices.", []]) {
      await expect(parse(envelope("plain", { scopeSummary }))).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });
});

it("accepts a receipt and a summary only with a proven reply", async () => {
  for (const member of [{ receipt: receiptOf(payloadOf("plain")) }, { scopeSummary: contract.summary }]) {
    for (const body of [
      { status: "completed", result: { sql: contract.sql } },
      { status: "abstained", code: "row_bound_unproven" },
      { status: "rejected", result: { sql: "", error: "no" } },
    ]) await expect(parse({ ...body, ...member })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  }
});

describe("verifyTenantSql", () => {
  it("sends the declared members only and parses the reply as a query reply", async () => {
    const receipt = receiptOf(payloadOf("verified"));
    const { akuma, post } = client({ ...envelope("verified"), receipt, scopeSummary: contract.summary });
    const request = { sql: contract.sql, dialect: "postgres", maxRows: 1000, execution: { rowProbe: false } } as const;
    // A JavaScript caller can pass anything.
    const reply = await akuma.verifyTenantSql({ ...request, prompt: "x", receipts: "signed" } as AkumaVerifyTenantSqlRequest);
    expect(reply).toMatchObject({ status: "completed", receipt, rowBound: { source: "saved" }, scopeSummary: { version: 1 } });
    expect((await run(reply).result).truncation).toBe("none");
    await akuma.verifyTenantSql({ sql: contract.sql, dialect: "postgres" });
    expect(post.mock.calls).toEqual([
      ["/v1/akuma/queries/verify", request], ["/v1/akuma/queries/verify", { sql: contract.sql, dialect: "postgres" }],
    ]);
    const refused = client({ status: "abstained", code: "tenant_scope_unproven" }).akuma;
    expect(await refused.verifyTenantSql(request)).toMatchObject({ status: "abstained", code: "tenant_scope_unproven", result: undefined });
  });

  it.each(contract.verifications as {
    name: string; request: { sql?: string; dialect: "postgres"; maxRows?: number; rowProbe?: boolean; sessionTimezone?: boolean; rebound?: true };
    base?: BaseName; reply?: Members; remove?: string[]; valid: boolean;
  }[])("a completed reply must prove this request: $name", async ({ request, base = "verified", reply, remove = [], valid }) => {
    const body = envelope(base, { scopeSummary: contract.summary, ...reply });
    for (const name of remove) {
      expect(body).toHaveProperty(name);
      delete body[name];
    }
    await parse(body); // the shared parser accepts every one of these replies
    const { rowProbe, sessionTimezone, rebound, ...terms } = request;
    const execution = { ...(rowProbe === undefined ? {} : { rowProbe }), ...(sessionTimezone === undefined ? {} : { sessionTimezone }) };
    const wire = {
      sql: contract.sql, ...terms, ...(Object.keys(execution).length === 0 ? {} : { execution }),
      ...(rebound ? { rebound: { receipt: "kzr_v1.test.test" } } : {}),
    };
    const { akuma, post } = client(body);
    const verified = akuma.verifyTenantSql(wire);
    expect(post.mock.calls).toEqual([["/v1/akuma/queries/verify", wire]]);
    if (valid) expect((await verified).result?.sql).toBe(reply?.sql ?? contract.sql);
    else await expect(verified).rejects.toMatchObject({ code: "INVALID_RESPONSE", message: "completed verification does not match the request" });
  });

  it("compares the reply with the request that was sent", async () => {
    const execution = { rowProbe: false };
    const post = vi.fn(async () => {
      execution.rowProbe = true;
      return envelope("verified", { scopeSummary: contract.summary });
    });
    const akuma = new AkumaClient({ post } as unknown as HttpClient);
    expect((await akuma.verifyTenantSql({ sql: contract.sql, dialect: "postgres", execution })).status).toBe("completed");
  });

  it("passes on a status that proves nothing", async () => {
    expect((await client({ status: "later" }).akuma.verifyTenantSql({ sql: "SELECT 1", dialect: "mysql" })).status).toBe("later");
  });

  it("refuses an incomplete request before any I/O", async () => {
    const { akuma, post } = client({});
    for (const request of [undefined, null, {}, { sql: " ", dialect: "postgres" }, { sql: "SELECT 1" }, ...[-1, 1.5, null, "5", NaN].map(maxRows => ({ sql: "SELECT 1", dialect: "postgres", maxRows })),
      ...[null, "kzr_v1.test.test", {}, { receipt: "kzc_v1.test.test" }].map(rebound => ({ sql: "SELECT 1", dialect: "postgres", rebound }))]) {
      await expect(akuma.verifyTenantSql(request as AkumaVerifyTenantSqlRequest)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(post).not.toHaveBeenCalled();
  });

  it("is not the owner's verifySavedQuery", async () => {
    const request = vi.fn().mockResolvedValue({ id: "q" });
    await new AkumaClient({ request } as unknown as HttpClient).verifySavedQuery("s", "q", { expectedSqlDigest: "d" });
    expect(request.mock.calls).toEqual([["POST", "/v1/akuma/sources/s/saved-queries/q/verify", { expectedSqlDigest: "d" }]]);
  });
});

it("asks for a receipt only when the caller does, and never on the legacy route", async () => {
  const { akuma, post } = client({ status: "abstained" });
  const request = { dialect: "postgres", prompt: "Rows?", receipts: "signed" } as const;
  await akuma.queryInteractive(request);
  await akuma.queryInteractive({ dialect: "postgres", prompt: "Rows?" });
  await akuma.query(request);
  expect(post.mock.calls.map(([, body]) => body)).toEqual([request, { dialect: "postgres", prompt: "Rows?" }, { dialect: "postgres", prompt: "Rows?" }]);
  expect(request.receipts).toBe("signed");
});

it("mints a token for SQL verification only when asked", async () => {
  const { akuma, post } = client({ token: "kzt_v1.test.test", expiresAt: "soon", policyRevision: 1, mode: "column_scope", sourceId: "s" });
  await akuma.mintTenantToken("s", { tenantValue: "a", allowSqlVerify: true });
  await akuma.mintTenantToken("s", { tenantValue: "a" });
  await akuma.mintTenantToken("s", { tenantValue: "a", allowSqlVerify: false });
  // An older server refuses a member that it does not know, whatever its value.
  expect(post.mock.calls.map(([, body]) => JSON.stringify(body))).toEqual([
    '{"tenantValue":"a","allowSqlVerify":true}', '{"tenantValue":"a"}', '{"tenantValue":"a"}',
  ]);
  await expect(akuma.mintTenantToken("s", { tenantValue: "a", allowSqlVerify: "yes" } as unknown as AkumaTenantTokenRequest))
    .rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(post).toHaveBeenCalledTimes(3);
});

it("hashes as SHA-256 does", () => {
  const texts = Array.from({ length: 200 }, (_, n) => "a".repeat(n));
  for (const text of [...texts, "é€😀".repeat(50), "\0\n", "x".repeat(100_000)]) {
    expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
  }
});

it("mints an export ceiling only when asked, and expects it back", async () => {
  const issued = { token: "kzt_v1.test.test", expiresAt: "soon", policyRevision: 1, mode: "column_scope", sourceId: "s" };
  const mint = (exportMaxRows: unknown, answer: Members = { exportMaxRows }) => {
    const { akuma, post } = client({ ...issued, ...answer });
    return { post, token: akuma.mintTenantToken("s", { tenantValue: "a", exportMaxRows } as AkumaTenantTokenRequest) };
  };
  for (const rows of [1001, 100000]) {
    const { post, token } = mint(rows);
    expect((await token).exportMaxRows).toBe(rows);
    expect(post.mock.calls[0]?.[1]).toEqual({ tenantValue: "a", exportMaxRows: rows });
  }
  for (const rows of [null, 0, 1000, 100001, 2000.5, "2000"]) {
    const { post, token } = mint(rows);
    await expect(token).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(post).not.toHaveBeenCalled();
  }
  expect(await mint(undefined, {}).token).not.toHaveProperty("exportMaxRows");
  for (const [rows, answer] of [[2000, {}], [2000, { exportMaxRows: 1500 }], [undefined, { exportMaxRows: 2000 }]] as const) {
    await expect(mint(rows, answer).token).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  }
});
