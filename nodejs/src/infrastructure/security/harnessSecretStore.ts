import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import {
  EditorialHarnessSecretError,
  HARNESS_SECRET_DEFAULT_TTL_SECONDS,
  HARNESS_SECRET_MAX_TTL_SECONDS,
  ScopedSecretLeaseManager,
  type HarnessSecretLeaseRequest,
  type HarnessSecretScope,
  type HarnessSecretStorePort,
  type ScopedSecretLease,
} from "../../services/editorialHarness/secretStore.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function validateSecretStoreBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new EditorialHarnessSecretError(
      "secret_store_invalid_url",
      "AI_HARNESS_SECRET_STORE_URL must be a valid URL",
    );
  }
  if (parsed.username || parsed.password) {
    throw new EditorialHarnessSecretError(
      "secret_store_invalid_url",
      "AI_HARNESS_SECRET_STORE_URL must not embed credentials in the URL",
    );
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new EditorialHarnessSecretError(
      "secret_store_insecure_transport",
      "AI_HARNESS_SECRET_STORE_URL must use HTTPS for non-loopback endpoints",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

export type OpenBaoHarnessSecretStoreOptions = {
  baseUrl: string;
  token: string;
  mountPath?: string;
  role?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type OpenBaoLeaseResponse = {
  lease_id?: unknown;
  lease_duration?: unknown;
  renewable?: unknown;
  data?: {
    api_key?: unknown;
    secret?: unknown;
    scope?: unknown;
  };
};

export class OpenBaoHarnessSecretStoreAdapter implements HarnessSecretStorePort {
  readonly storeKind = "managed_store" as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly mountPath: string;
  private readonly role: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: OpenBaoHarnessSecretStoreOptions) {
    this.baseUrl = validateSecretStoreBaseUrl(options.baseUrl);
    this.token = String(options.token || "").trim();
    if (!this.token) {
      throw new EditorialHarnessSecretError(
        "secret_store_missing_token",
        "AI_HARNESS_SECRET_STORE_TOKEN is required when AI_HARNESS_SECRET_STORE_MODE=openbao",
      );
    }
    this.mountPath = String(options.mountPath || "v1/ai-harness").replace(/^\/+|\/+$/g, "");
    this.role = String(options.role || "editorial-harness-worker").trim() || "editorial-harness-worker";
    this.timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 10_000, 30_000));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  async acquireScopedSecret(request: HarnessSecretLeaseRequest): Promise<ScopedSecretLease> {
    const endpoint = `${this.baseUrl}/${this.mountPath}/creds/${encodeURIComponent(this.role)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Vault-Token": this.token,
        },
        body: JSON.stringify({
          worker_id: request.workerId,
          task_id: request.taskId,
          provider: request.provider,
          scope: request.scope,
          correlation_id: request.correlationId,
          ttl: `${request.ttlSeconds}s`,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new EditorialHarnessSecretError(
        "secret_store_unreachable",
        "Managed secret store request failed due to a transport or timeout error",
      );
    }

    if (!response.ok) {
      throw new EditorialHarnessSecretError(
        "secret_store_rejected",
        `Managed secret store rejected scoped secret request (HTTP ${response.status})`,
      );
    }

    let payload: OpenBaoLeaseResponse;
    try {
      payload = (await response.json()) as OpenBaoLeaseResponse;
    } catch {
      throw new EditorialHarnessSecretError(
        "secret_store_malformed_response",
        "Managed secret store returned non-JSON payload",
      );
    }

    const leaseId = String(payload?.lease_id ?? "").trim();
    const leaseDuration = Number(payload?.lease_duration);
    const secretValue = String(payload?.data?.api_key ?? payload?.data?.secret ?? "").trim();
    const returnedScope = String(payload?.data?.scope ?? request.scope).trim() as HarnessSecretScope;

    if (!leaseId || !secretValue || !Number.isFinite(leaseDuration) || leaseDuration <= 0) {
      throw new EditorialHarnessSecretError(
        "secret_store_malformed_response",
        "Managed secret store response is missing required lease fields",
      );
    }

    const nowMs = this.now();
    return {
      leaseId,
      scope: returnedScope,
      provider: request.provider,
      secretValue,
      issuedAt: new Date(nowMs),
      expiresAt: new Date(nowMs + Math.floor(leaseDuration) * 1_000),
      renewable: Boolean(payload?.renewable),
      storeKind: "managed_store",
    };
  }

  async revokeLease(leaseId: string): Promise<void> {
    const normalized = String(leaseId || "").trim();
    if (!normalized) return;
    const response = await this.fetchImpl(`${this.baseUrl}/v1/sys/leases/revoke`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Vault-Token": this.token,
      },
      body: JSON.stringify({ lease_id: normalized }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok && response.status !== 404) {
      throw new EditorialHarnessSecretError(
        "secret_store_revoke_failed",
        `Managed secret store failed to revoke lease (HTTP ${response.status})`,
      );
    }
  }
}

export type InMemoryHarnessSecretStoreOptions = {
  secretsByScope?: Partial<Record<HarnessSecretScope, string>>;
  now?: () => number;
  available?: boolean;
};

export class InMemoryHarnessSecretStoreAdapter implements HarnessSecretStorePort {
  readonly storeKind = "memory" as const;
  private readonly secrets = new Map<HarnessSecretScope, string>();
  private readonly now: () => number;
  private available: boolean;
  private issuedCount = 0;
  private readonly revokedIds: string[] = [];

  constructor(options: InMemoryHarnessSecretStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.available = options.available ?? true;
    if (options.secretsByScope) {
      for (const [scope, secret] of Object.entries(options.secretsByScope)) {
        if (secret) {
          this.secrets.set(scope as HarnessSecretScope, secret);
        }
      }
    }
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  issuedLeaseCount(): number {
    return this.issuedCount;
  }

  revokedLeaseIds(): string[] {
    return [...this.revokedIds];
  }

  async acquireScopedSecret(request: HarnessSecretLeaseRequest): Promise<ScopedSecretLease> {
    if (!this.available) {
      throw new EditorialHarnessSecretError(
        "secret_store_unavailable",
        "In-memory harness secret store is currently unavailable",
      );
    }
    const secretValue = this.secrets.get(request.scope);
    if (!secretValue) {
      throw new EditorialHarnessSecretError(
        "secret_scope_not_provisioned",
        `No secret provisioned in store for scope ${request.scope}`,
      );
    }
    this.issuedCount += 1;
    const nowMs = this.now();
    return {
      leaseId: `mem-lease-${this.issuedCount}-${randomUUID()}`,
      scope: request.scope,
      provider: request.provider,
      secretValue,
      issuedAt: new Date(nowMs),
      expiresAt: new Date(nowMs + request.ttlSeconds * 1_000),
      renewable: false,
      storeKind: "memory",
    };
  }

  async revokeLease(leaseId: string): Promise<void> {
    if (leaseId) {
      this.revokedIds.push(leaseId);
    }
  }
}

export type HarnessSecretEnvInput = {
  AI_HARNESS_SECRET_STORE_MODE?: "disabled" | "openbao" | "memory";
  AI_HARNESS_SECRET_STORE_URL?: string;
  AI_HARNESS_SECRET_STORE_MOUNT?: string;
  AI_HARNESS_SECRET_STORE_ROLE?: string;
  AI_HARNESS_SECRET_STORE_TOKEN?: string;
  AI_HARNESS_SECRET_TTL_SECONDS?: number;
};

export function createHarnessSecretManagerFromEnv(
  source: HarnessSecretEnvInput = env,
): ScopedSecretLeaseManager | null {
  const mode = source.AI_HARNESS_SECRET_STORE_MODE ?? "disabled";
  if (mode === "disabled") {
    return null;
  }
  const ttlSeconds = source.AI_HARNESS_SECRET_TTL_SECONDS ?? HARNESS_SECRET_DEFAULT_TTL_SECONDS;
  const workerId = String(source.AI_HARNESS_SECRET_STORE_ROLE || "editorial-harness-worker").trim();

  if (mode === "memory") {
    return new ScopedSecretLeaseManager(new InMemoryHarnessSecretStoreAdapter(), {
      workerId,
      defaultTtlSeconds: ttlSeconds,
      maxTtlSeconds: HARNESS_SECRET_MAX_TTL_SECONDS,
    });
  }

  const adapter = new OpenBaoHarnessSecretStoreAdapter({
    baseUrl: String(source.AI_HARNESS_SECRET_STORE_URL || ""),
    token: String(source.AI_HARNESS_SECRET_STORE_TOKEN || ""),
    mountPath: source.AI_HARNESS_SECRET_STORE_MOUNT,
    role: workerId,
  });
  return new ScopedSecretLeaseManager(adapter, {
    workerId,
    defaultTtlSeconds: ttlSeconds,
    maxTtlSeconds: HARNESS_SECRET_MAX_TTL_SECONDS,
  });
}
