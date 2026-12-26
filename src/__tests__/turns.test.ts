import { describe, expect, it, vi } from "vitest";
import { AkumaClient } from "../clients/akuma";
import { answerClarification, followUpFrom } from "../index";
import type { HttpClient } from "../core/http";
import type { AkumaInteractiveQueryRequest, AkumaInteractiveQueryResponse } from "../types/akuma";
import contract from "./clarification_contract.json";

// The fixture is shared byte for byte with the server and the other SDKs.
const STORED = "77777777-7777-4777-8777-000000000001";
const plain = JSON.stringify(contract.reply);
const request: AkumaInteractiveQueryRequest = { dialect: "postgres", prompt: "Rows?" };

const client = (body: unknown = { status: "abstained" }) => {
  const calls = { post: vi.fn().mockResolvedValue(body), requestWithHeaders: vi.fn().mockResolvedValue(body) };
  return { ...calls, akuma: new AkumaClient(calls as unknown as HttpClient) };
};
const parse = (body: unknown) => client(body).akuma.queryInteractive(request);
const refused = (code: string, message: string | RegExp = /./) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) as string });
const invalid = (message: RegExp) => refused("INVALID_REQUEST", message);

function edited([before, after]: string[]): unknown {
  if (plain.split(before).length !== 2) throw new Error(`${before} is not in the reply once`);
  return JSON.parse(plain.split(before).join(after));
}

describe("stateless clarifications", () => {
  it.each(contract.replies)("reply: $name", async ({ replace, valid }) => {
    const reply = parse(replace ? edited(replace) : contract.reply);
    if (!valid) return expect(reply).rejects.toEqual(refused("INVALID_RESPONSE"));
    expect((await reply).clarification?.options[0].ref?.kind).toBe("time_column");
  });

  it.each(contract.refs)("reference: $name", async ({ ref, valid }) => {
    const changed = structuredClone(contract.reply) as { clarification: { options: { ref: unknown }[] } };
    changed.clarification.options[0].ref = ref;
    if (!valid) return expect(parse(changed)).rejects.toEqual(refused("INVALID_RESPONSE", /^invalid stateless clarification$/));
    expect((await parse(changed)).clarification?.options[0].ref).toEqual(ref);
  });

  it("treats a null, empty or false member as absent", async () => {
    const reply = edited(['"column":"issued_at"', '"column":"issued_at","code":null,"name":"","tenantSchema":false']);
    await expect(parse(reply)).resolves.toMatchObject({ status: "needs_clarification" });
  });

  it("leaves other clarifications as they were", async () => {
    const reply = { status: "needs_clarification", clarification: { ...contract.reply.clarification,
      kind: "llm", clarificationToken: STORED, options: "abcd".split("").map(id => ({ id, label: id })) } };
    await expect(parse(reply)).resolves.toMatchObject(reply);
  });

  it.each(contract.answers)("answer: $name", async ({ request: original, optionId, body }) => {
    const before = structuredClone(original);
    const { post, akuma } = client();
    const reply = await parse(contract.reply);
    await akuma.queryInteractive(answerClarification(original as AkumaInteractiveQueryRequest, reply, optionId));
    expect(post.mock.calls).toEqual([["/v1/akuma/queries/interactive", body]]);
    expect(original).toEqual(before);
  });

  it("replaces an earlier choice", async () => {
    const reply = await parse(contract.reply);
    const first = answerClarification(request, reply, "o1");
    expect(answerClarification(first, reply, "o2").clarificationReply?.optionId).toBe("o2");
    expect(first.clarificationReply?.optionId).toBe("o1");
  });

  it("refuses what it cannot answer", async () => {
    const reply = await parse(contract.reply);
    const stored = { ...reply, clarification: { ...reply.clarification!, clarificationToken: STORED } };
    expect(() => answerClarification(request, stored, "o1")).toThrow(invalid(/consumeClarification/));
    for (const id of ["o3", "", undefined]) {
      expect(() => answerClarification(request, reply, id as string)).toThrow(invalid(/optionId/));
    }
    for (const other of [{ ...reply, status: "completed" }, { status: "needs_clarification" }, undefined]) {
      expect(() => answerClarification(request, other as AkumaInteractiveQueryResponse, "o1")).toThrow(invalid(/clarification$/));
    }
    for (const original of [{ ...request, prompt: " " }, undefined]) {
      expect(() => answerClarification(original as AkumaInteractiveQueryRequest, reply, "o1")).toThrow(invalid(/request/));
    }
  });

  it.each(["kzc_v1.test.test", " kzc_v1.test.test", "kzc_v1."])("never consumes %j", async clarificationToken => {
    const { requestWithHeaders, akuma } = client();
    await expect(akuma.consumeClarification({ clarificationToken, optionId: "o1", idempotencyKey: "k" }))
      .rejects.toEqual(invalid(/answerClarification/));
    expect(requestWithHeaders).not.toHaveBeenCalled();
  });
});

describe("follow-ups", () => {
  const completed = { status: "completed", receipt: "kzr_v1.test.test", result: { sql: " SELECT 1\n" } };

  it("copies the earlier turn unchanged", () => {
    expect(followUpFrom(completed as AkumaInteractiveQueryResponse, " Revenue? ")).toEqual(
      { priorQuestion: " Revenue? ", priorSql: " SELECT 1\n", receipt: "kzr_v1.test.test" });
  });

  it.each([
    ["no reply", undefined, "Q", /completed/],
    ["another status", { ...completed, status: "rejected" }, "Q", /completed/],
    ["no result", { ...completed, result: undefined }, "Q", /completed/],
    ["no SQL", { ...completed, result: { sql: " " } }, "Q", /completed/],
    ["no receipt", { ...completed, receipt: undefined }, "Q", /receipts: "signed"/],
    ["no question", completed, " ", /question/],
  ])("refuses %s", (_name, reply, question, message) => {
    expect(() => followUpFrom(reply as AkumaInteractiveQueryResponse, question)).toThrow(invalid(message));
  });
});

describe("requests", () => {
  const turn = {
    clarifications: "stateless", clarificationReply: { token: "kzc_v1.test.test", optionId: "o1" },
    followUp: { priorQuestion: "Q", priorSql: "SELECT 1", receipt: "kzr_v1.test.test" },
  } as const;

  it("sends the members only when they are set", async () => {
    const { post, akuma } = client();
    await akuma.queryInteractive(request);
    await akuma.queryInteractive({ ...request, ...turn });
    expect(post.mock.calls.map(([, body]) => body as unknown)).toEqual([request, { ...request, ...turn }]);
  });

  it("never sends them to the legacy route", async () => {
    const { post, akuma } = client({ sql: "SELECT 1" });
    const full = { ...request, ...turn };
    await akuma.query(full);
    expect(post.mock.calls).toEqual([["/v1/akuma/query", request]]);
    expect(full).toEqual({ ...request, ...turn });
  });
});
