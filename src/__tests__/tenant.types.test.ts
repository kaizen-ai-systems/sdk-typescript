import { describe, expect, it } from "vitest";
import { assertNever, type KaiAskResult, type KaiDatabase, type KaiGuardResult, type KaiTenant, matchStatus } from "../index";
import type { AkumaMySqlConnectionLike, AkumaPgClientLike } from "../types/akuma";

// `npm test` runs tsc first, and an unused @ts-expect-error is an error there. The
// functions are never called: compiling them is the test.

async function rowsNeedNarrowing(tenant: KaiTenant) {
  const asked = await tenant.ask<{ id: number }>("How many orders?");
  // @ts-expect-error only a completed result has rows
  void asked.rows;
  if (asked.status === "completed") return asked.rows[0].id + asked.rowCap;
  // @ts-expect-error nothing else has SQL
  void asked.sql;
  const guarded = await tenant.guard("SELECT 1");
  // @ts-expect-error guard() never asks a question back
  return guarded.status === "needs_clarification";
}

const completed = () => 1;
const needs_clarification = () => 2;
const abstained = () => 3;
const rejected = () => 4;

function everyStatusNeedsAHandler(asked: KaiAskResult, guarded: KaiGuardResult) {
  matchStatus(asked, { completed, needs_clarification, abstained, rejected });
  matchStatus(guarded, { completed, abstained, rejected });
  // @ts-expect-error needs_clarification has no handler
  matchStatus(asked, { completed, abstained, rejected });
  // @ts-expect-error rejected has no handler
  matchStatus(guarded, { completed, abstained });
}

function everyStatusNeedsACase(result: KaiAskResult): number {
  switch (result.status) {
    case "completed": return result.rowCount;
    case "abstained": return 0;
    case "rejected": return result.httpStatus;
    // @ts-expect-error needs_clarification has no case
    default: return assertNever(result);
  }
}

function everyStatusHasACase(result: KaiAskResult): number {
  switch (result.status) {
    case "completed": return result.rowCount;
    case "needs_clarification": return result.options.length;
    case "abstained": return 0;
    case "rejected": return result.httpStatus;
    default: return assertNever(result);
  }
}

/** The limit of the types: a switch without a default compiles with a case missing. */
function aSwitchAloneForcesNothing(result: KaiAskResult): void {
  switch (result.status) {
    case "completed": break;
    case "abstained": break;
  }
}

// The shapes of the drivers' own types. This package does not depend on the drivers.
interface PgClient extends AkumaPgClientLike { connect(): Promise<void>; end(): Promise<void> }
interface PgPoolClient extends AkumaPgClientLike { release(error?: Error | boolean): void }
interface MySqlConnection extends AkumaMySqlConnectionLike { execute(sql: string): Promise<unknown>; end(): Promise<void> }

function onlyPools(client: PgClient, poolClient: PgPoolClient, connection: MySqlConnection, callable: () => Promise<unknown>) {
  // @ts-expect-error a client of pg
  const first: KaiDatabase = client;
  // @ts-expect-error a client of a pg pool
  const second: KaiDatabase = poolClient;
  // @ts-expect-error a connection of mysql2
  const third: KaiDatabase = connection;
  // @ts-expect-error a function
  const fourth: KaiDatabase = callable;
  return [first, second, third, fourth];
}

describe("the result types", () => {
  it("compile, which tsc checks", () => {
    expect([rowsNeedNarrowing, everyStatusNeedsAHandler, everyStatusNeedsACase, everyStatusHasACase, aSwitchAloneForcesNothing, onlyPools]
      .every(check => typeof check === "function")).toBe(true);
  });
});

describe("matchStatus", () => {
  const handlers = { completed, needs_clarification, abstained, rejected };

  it("calls the handler of the status with the result", () => {
    const result = { status: "abstained", code: "x", hint: "y" } as const;
    expect(matchStatus(result as KaiAskResult, { ...handlers, abstained: value => value })).toBe(result);
  });

  it.each(["queued", "constructor", "__proto__", "toString", ""])("throws for the status %j and calls no handler", (status) => {
    let calls = 0;
    const count = () => { calls++; };
    const counting = { completed: count, needs_clarification: count, abstained: count, rejected: count };
    expect(() => matchStatus({ status } as unknown as KaiAskResult, counting)).toThrow("This status has no handler");
    expect(calls).toBe(0);
  });

  it("assertNever throws and does not quote the value", () => {
    expect(() => assertNever({ status: "secret" } as never)).toThrow(/^This status has no branch$/);
  });
});
