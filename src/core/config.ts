import type { KaiDatabase, KaiDialect } from "../types/tenant";

export interface KaizenConfig {
  baseUrl?: string;
  apiKey?: string;
  /** HTTP timeout of a request to Kaizen, in milliseconds. 30000 by default.
   * From v0.29.0 it also bounds reading the response body. */
  timeout?: number;

  /** tenant() needs sourceId, dialect and db. */
  sourceId?: string;
  dialect?: KaiDialect;
  db?: KaiDatabase;
  /** Statement timeout of the run on your database, in milliseconds. 5000 by
   * default. This is not the HTTP timeout. On MySQL and MariaDB a session that
   * already has a lower positive statement timeout keeps its own. */
  timeoutMs?: number;
  /** PostgreSQL only: the setting that your row-level security policies read. */
  rlsSetting?: string;
  /** Lifetime of a minted tenant token, 60 to 3600. 300 by default. */
  tokenTtlSeconds?: number;
  /** Most tenant tokens kept in memory, 1 to 10000. 1000 by default. */
  tokenCacheSize?: number;
}

export const DEFAULT_BASE_URL = "https://api.kaizenaisystems.com";
export const DEFAULT_TIMEOUT_MS = 30000;
export const SDK_VERSION = "0.30.0";
