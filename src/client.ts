import { AkumaClient } from "./clients/akuma";
import { EnzanClient } from "./clients/enzan";
import { SozoClient } from "./clients/sozo";
import { type TenantHandles, tenantHandles } from "./clients/tenant";
import { KaizenConfig } from "./core/config";
import { HttpClient } from "./core/http";
import { type Operation, reconfigured } from "./core/tokenCache";
import type { KaiTenant } from "./types/tenant";

export interface HealthResponse {
  status: string;
  version: string;
  products: string[];
  build?: { id: string } | null;
}

export class KaizenClient {
  private readonly http: HttpClient;
  private readonly tenants: TenantHandles;
  // Counts the changes of the key and the base URL. A tenant call that began
  // before a change stops at its next step.
  private generation = 0;
  public readonly akuma: AkumaClient;
  public readonly enzan: EnzanClient;
  public readonly sozo: SozoClient;

  constructor(config: KaizenConfig = {}) {
    this.http = new HttpClient(config);
    this.akuma = new AkumaClient(this.http);
    this.enzan = new EnzanClient(this.http);
    this.sozo = new SozoClient(this.http);
    this.tenants = tenantHandles(config, this.http, () => this.snapshot());
  }

  setApiKey(key: string): void {
    this.http.setApiKey(key);
    this.reset();
  }

  setBaseUrl(url: string): void {
    this.http.setBaseUrl(url);
    this.reset();
  }

  /** The questions and statements of one tenant, run on your own database. Server
   * side only: the client holds your API key and your database pool. It needs
   * sourceId, dialect and db in the client's configuration, and makes no request. */
  tenant(tenantId: string): KaiTenant {
    return this.tenants.open(tenantId);
  }

  async health(): Promise<HealthResponse> {
    return this.http.get<HealthResponse>("/health");
  }

  private reset(): void {
    this.generation++;
    this.tenants.reset();
  }

  private snapshot(): Operation {
    const { generation } = this;
    return Object.freeze({
      ...this.http.settings(), generation,
      check: () => { if (generation !== this.generation) throw reconfigured(); },
    });
  }
}
