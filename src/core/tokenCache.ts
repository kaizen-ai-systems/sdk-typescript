import { KaizenError } from "./errors";
import type { HttpSettings } from "./http";

/** The settings of the moment a call began. All of its requests use them. */
export interface Operation extends HttpSettings {
  readonly generation: number;
  /** Throws CLIENT_RECONFIGURED when the client's key or base URL changed since. */
  check(): void;
}

/** What a token may do. Only a guard token can submit SQL. */
export type Capability = "ask" | "guard";

/** Hears of a credential that a reply held, whether or not the reply was accepted. */
export type Learn = (credential: string) => void;

/** Mints a token and checks the reply. An abort of signal cancels the request. */
export type Mint = (
  op: Operation, capability: Capability, tenantId: string, signal: AbortSignal, learn: Learn,
) => Promise<string>;

export interface TenantToken {
  readonly token: string;
  /** The end of its life on the cache's monotonic clock, never later than the server's. */
  readonly expiresAtMs: number;
}

const localErrors = new WeakSet<object>();

/** An error with a fixed text of the SDK, which holds nothing that the API sent. */
export function localError(message: string, code: string): KaizenError {
  const error = new KaizenError(message, undefined, code);
  localErrors.add(error);
  return error;
}

export function isLocalError(error: unknown): error is KaizenError {
  return typeof error === "object" && error !== null && localErrors.has(error);
}

export function reconfigured(): KaizenError {
  return localError("The client was reconfigured while this call was running. Call again.", "CLIENT_RECONFIGURED");
}

/** A token with this much life left, or less, is never sent. */
export const DEAD_ZONE_MS = 10_000;
/** The server's clock drops the fraction of the second in which it mints. */
export const ISSUE_MARGIN_MS = 1_000;
/** The most mint requests of one client that can be open at once. */
export const MAX_PENDING_MINTS = 256;

interface Entry extends TenantToken {
  readonly generation: number;
  readonly tenantId: string;
  readonly refreshAtMs: number; // on the same clock as expiresAtMs
}

interface Flight {
  readonly generation: number;
  readonly abort: AbortController;
  /** What the mint has learned so far. */
  readonly credentials: string[];
  promise: Promise<Entry>;
}

/** Whether a failed mint says nothing about the next one. A status that arrived decides
 * alone, so a refusal stays one when the connection broke right after it. */
function transient(error: unknown): boolean {
  if (!(error instanceof KaizenError)) return false;
  const { code, status } = error;
  if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
  return code === "NETWORK" || code === "TIMEOUT";
}

/** The tenant tokens of one client.
 *
 * Invariants:
 *  1. A token is returned only for the tenant, the capability and the generation
 *     that it was minted for.
 *  2. One mint at most is open per generation, capability and tenant. A flight
 *     removes its own pending entry and no other.
 *  3. A flight of an older generation stores nothing.
 *  4. A failed mint is never stored. An old token is used after one only when the
 *     failure is transient and the token is still valid.
 *  5. `unresolved` counts the mint requests that have not settled. clear() leaves
 *     it alone, so a reset is no way around MAX_PENDING_MINTS.
 *  6. Time is the monotonic clock. A wall clock that jumps changes nothing.
 *  7. Every caller that waited for a flight learns the credentials of its reply,
 *     whether the flight failed or not, and before the caller goes on. */
export class TenantTokenCache {
  private generation = 0;
  private readonly entries = new Map<string, Entry>(); // the least recently used first
  private readonly pending = new Map<string, Flight>();
  private unresolved = 0;

  constructor(
    private readonly mint: Mint,
    private readonly options: { ttlSeconds: number; size: number; now: () => number },
  ) {}

  async get(op: Operation, capability: Capability, tenantId: string, learn: Learn): Promise<TenantToken> {
    op.check();
    const key = `${capability}\0${tenantId}`;
    let entry = this.entries.get(key);
    if (entry && (entry.tenantId !== tenantId || entry.generation !== op.generation)) {
      this.entries.delete(key);
      entry = undefined;
    }
    if (entry && this.options.now() < entry.refreshAtMs) return this.use(key, entry);

    let flight = this.pending.get(key);
    if (!flight) {
      if (this.unresolved >= MAX_PENDING_MINTS) {
        if (entry && this.usable(entry)) return this.use(key, entry);
        throw localError("Too many tenant tokens are being minted. Try again shortly.", "TOKEN_MINT_BUSY");
      }
      flight = this.start(op, key, capability, tenantId);
    }
    let minted: Entry;
    try {
      minted = await flight.promise;
    } catch (error) {
      op.check();
      if (entry && transient(error) && this.entries.get(key) === entry && this.usable(entry)) {
        return this.use(key, entry);
      }
      throw error;
    } finally {
      flight.credentials.forEach(credential => learn(credential));
    }
    op.check();
    this.requireLife(minted);
    return minted;
  }

  /** Throws when the token is in the dead zone. Time passes between get() and the
   * request, so the caller asks again right before it sends the token. */
  requireLife(token: TenantToken): void {
    if (!this.usable(token)) {
      throw localError("The tenant token has too little of its lifetime left to be sent. Try again.", "TOKEN_LIFETIME");
    }
  }

  /** Forgets a token that the API refused, unless a newer one took its place. */
  evict(op: Operation, capability: Capability, tenantId: string, token: string): void {
    const key = `${capability}\0${tenantId}`;
    const entry = this.entries.get(key);
    if (entry && entry.token === token && entry.generation === op.generation) this.entries.delete(key);
  }

  clear(): void {
    this.generation++;
    const flights = [...this.pending.values()];
    this.entries.clear();
    this.pending.clear();
    for (const flight of flights) flight.abort.abort();
  }

  private usable({ expiresAtMs }: TenantToken): boolean {
    return expiresAtMs - this.options.now() > DEAD_ZONE_MS;
  }

  private use(key: string, entry: Entry): Entry {
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private start(op: Operation, key: string, capability: Capability, tenantId: string): Flight {
    const flight = { generation: op.generation, abort: new AbortController(), credentials: [] as string[] } as Flight;
    // Pending before the mint's first line runs, so that a mint that throws at once
    // finds its entry and removes it.
    this.pending.set(key, flight);
    flight.promise = this.fly(flight, op, key, capability, tenantId);
    return flight;
  }

  private async fly(flight: Flight, op: Operation, key: string, capability: Capability, tenantId: string): Promise<Entry> {
    const { ttlSeconds, size, now } = this.options;
    const startedAt = now();
    this.unresolved++;
    try {
      const token = await this.mint(op, capability, tenantId, flight.abort.signal, credential => flight.credentials.push(credential));
      if (flight.generation !== this.generation) throw reconfigured();
      const expiresAtMs = startedAt + ttlSeconds * 1000 - ISSUE_MARGIN_MS;
      const refreshAtMs = expiresAtMs - Math.max(30_000, ttlSeconds * 200);
      const entry: Entry = { generation: flight.generation, tenantId, token, expiresAtMs, refreshAtMs };
      this.entries.delete(key);
      if (this.entries.size >= size) this.entries.delete(this.entries.keys().next().value as string);
      this.entries.set(key, entry);
      return entry;
    } finally {
      this.unresolved--;
      if (this.pending.get(key) === flight) this.pending.delete(key);
    }
  }
}
