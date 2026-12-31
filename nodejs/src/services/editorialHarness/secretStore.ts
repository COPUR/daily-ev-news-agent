import type { LlmGatewayProvider } from "../llmGateway/index.js";

export type HarnessSecretScope =
  | "llm:local"
  | "llm:openai"
  | "llm:anthropic"
  | "llm:xai"
  | "llm:huggingface"
  | "llm:ollama";

export type HarnessSecretStoreKind = "managed_store" | "memory" | "disabled";

export type ScopedSecretLease = {
  leaseId: string;
  scope: HarnessSecretScope;
  provider: LlmGatewayProvider;
  secretValue: string;
  issuedAt: Date;
  expiresAt: Date;
  renewable: boolean;
  storeKind: HarnessSecretStoreKind;
};

export type HarnessSecretLeaseRequest = {
  workerId: string;
  taskId: string;
  provider: LlmGatewayProvider;
  scope: HarnessSecretScope;
  correlationId: string;
  ttlSeconds: number;
};

export interface HarnessSecretStorePort {
  readonly storeKind: HarnessSecretStoreKind;
  acquireScopedSecret(request: HarnessSecretLeaseRequest): Promise<ScopedSecretLease>;
  revokeLease(leaseId: string): Promise<void>;
}

export type RedactedSecretLeaseMetadata = {
  secretLeaseId: string;
  secretScope: HarnessSecretScope;
  secretStoreKind: HarnessSecretStoreKind;
  secretExpiresAt: string;
};

export class EditorialHarnessSecretError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EditorialHarnessSecretError";
    this.code = code;
  }
}

const ALLOWED_PROVIDER_SCOPES: Record<LlmGatewayProvider, HarnessSecretScope> = {
  local: "llm:local",
  openai: "llm:openai",
  anthropic: "llm:anthropic",
  xai: "llm:xai",
  huggingface: "llm:huggingface",
  ollama: "llm:ollama",
};

export const HARNESS_SECRET_MIN_TTL_SECONDS = 10;
export const HARNESS_SECRET_MAX_TTL_SECONDS = 900;
export const HARNESS_SECRET_DEFAULT_TTL_SECONDS = 300;
const DEFAULT_REFRESH_SKEW_MS = 5_000;

export function harnessScopeForProvider(provider: LlmGatewayProvider): HarnessSecretScope {
  const scope = ALLOWED_PROVIDER_SCOPES[provider];
  if (!scope) {
    throw new EditorialHarnessSecretError(
      "secret_scope_unsupported_provider",
      `Unsupported editorial harness LLM provider for scoped secret: ${String(provider)}`,
    );
  }
  return scope;
}

export function redactSecretLeaseMetadata(
  lease: Pick<ScopedSecretLease, "leaseId" | "scope" | "storeKind" | "expiresAt">,
): RedactedSecretLeaseMetadata {
  return {
    secretLeaseId: lease.leaseId,
    secretScope: lease.scope,
    secretStoreKind: lease.storeKind,
    secretExpiresAt: lease.expiresAt.toISOString(),
  };
}

export type ScopedSecretLeaseManagerOptions = {
  workerId: string;
  maxTtlSeconds?: number;
  defaultTtlSeconds?: number;
  refreshSkewMs?: number;
  now?: () => number;
};

export type AcquireTaskSecretInput = {
  taskId: string;
  provider: LlmGatewayProvider;
  scope?: HarnessSecretScope;
  correlationId: string;
  ttlSeconds?: number;
};

function normalizeIdentifier(value: unknown, label: string): string {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > 128) {
    throw new EditorialHarnessSecretError(
      "secret_request_invalid",
      `Editorial harness secret request requires a valid ${label}`,
    );
  }
  return normalized;
}

export class ScopedSecretLeaseManager {
  private readonly workerId: string;
  private readonly maxTtlSeconds: number;
  private readonly defaultTtlSeconds: number;
  private readonly refreshSkewMs: number;
  private readonly now: () => number;
  private readonly activeLeases = new Map<string, ScopedSecretLease>();

  constructor(
    private readonly store: HarnessSecretStorePort,
    options: ScopedSecretLeaseManagerOptions,
  ) {
    this.workerId = normalizeIdentifier(options.workerId, "workerId");
    const maxTtl = options.maxTtlSeconds ?? HARNESS_SECRET_MAX_TTL_SECONDS;
    if (!Number.isInteger(maxTtl) || maxTtl < HARNESS_SECRET_MIN_TTL_SECONDS || maxTtl > HARNESS_SECRET_MAX_TTL_SECONDS) {
      throw new EditorialHarnessSecretError(
        "secret_policy_invalid_max_ttl",
        `maxTtlSeconds must be an integer between ${HARNESS_SECRET_MIN_TTL_SECONDS} and ${HARNESS_SECRET_MAX_TTL_SECONDS}`,
      );
    }
    this.maxTtlSeconds = maxTtl;
    const defaultTtl = options.defaultTtlSeconds ?? Math.min(HARNESS_SECRET_DEFAULT_TTL_SECONDS, maxTtl);
    if (!Number.isInteger(defaultTtl) || defaultTtl < HARNESS_SECRET_MIN_TTL_SECONDS || defaultTtl > this.maxTtlSeconds) {
      throw new EditorialHarnessSecretError(
        "secret_policy_invalid_default_ttl",
        `defaultTtlSeconds must be an integer between ${HARNESS_SECRET_MIN_TTL_SECONDS} and ${this.maxTtlSeconds}`,
      );
    }
    this.defaultTtlSeconds = defaultTtl;
    this.refreshSkewMs = Math.max(0, options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS);
    this.now = options.now ?? (() => Date.now());
  }

  private cacheKey(taskId: string, scope: HarnessSecretScope): string {
    return `${this.workerId}:${taskId}:${scope}`;
  }

  private isLeaseReusable(lease: ScopedSecretLease, nowMs: number): boolean {
    return lease.expiresAt.getTime() - this.refreshSkewMs > nowMs;
  }

  private validateRequestedTtl(ttlSeconds: number): number {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < HARNESS_SECRET_MIN_TTL_SECONDS || ttlSeconds > this.maxTtlSeconds) {
      throw new EditorialHarnessSecretError(
        "secret_ttl_out_of_bounds",
        `Requested secret TTL (${String(ttlSeconds)}s) must be an integer between ${HARNESS_SECRET_MIN_TTL_SECONDS}s and ${this.maxTtlSeconds}s`,
      );
    }
    return ttlSeconds;
  }

  private validateReturnedLease(
    lease: ScopedSecretLease,
    expectedScope: HarnessSecretScope,
    expectedProvider: LlmGatewayProvider,
    nowMs: number,
  ): ScopedSecretLease {
    if (!lease || typeof lease !== "object") {
      throw new EditorialHarnessSecretError("secret_lease_invalid", "Secret store returned an empty lease");
    }
    if (!String(lease.leaseId || "").trim()) {
      throw new EditorialHarnessSecretError("secret_lease_invalid", "Secret store returned a lease without leaseId");
    }
    if (!String(lease.secretValue || "").trim()) {
      throw new EditorialHarnessSecretError("secret_lease_invalid", "Secret store returned an empty secret value");
    }
    if (lease.scope !== expectedScope || lease.provider !== expectedProvider) {
      throw new EditorialHarnessSecretError(
        "secret_lease_scope_mismatch",
        `Secret store returned scope ${String(lease.scope)} for provider ${String(lease.provider)}, expected ${expectedScope}`,
      );
    }
    const expiresMs = lease.expiresAt instanceof Date ? lease.expiresAt.getTime() : Number.NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      throw new EditorialHarnessSecretError("secret_lease_expired", "Secret store returned an already-expired lease");
    }
    if (expiresMs - nowMs > this.maxTtlSeconds * 1_000) {
      throw new EditorialHarnessSecretError(
        "secret_lease_ttl_exceeded",
        `Secret store returned a lease exceeding max TTL (${this.maxTtlSeconds}s)`,
      );
    }
    return lease;
  }

  async acquireForTask(input: AcquireTaskSecretInput): Promise<ScopedSecretLease> {
    const taskId = normalizeIdentifier(input.taskId, "taskId");
    const correlationId = normalizeIdentifier(input.correlationId, "correlationId");
    const expectedScope = harnessScopeForProvider(input.provider);
    const requestedScope = input.scope ?? expectedScope;
    if (requestedScope !== expectedScope) {
      throw new EditorialHarnessSecretError(
        "secret_scope_unauthorized",
        `Requested secret scope "${String(requestedScope)}" is not authorized for provider "${input.provider}" (expected "${expectedScope}")`,
      );
    }
    const ttlSeconds = this.validateRequestedTtl(input.ttlSeconds ?? this.defaultTtlSeconds);
    const nowMs = this.now();
    const key = this.cacheKey(taskId, expectedScope);
    const cached = this.activeLeases.get(key);
    if (cached && this.isLeaseReusable(cached, nowMs)) {
      return cached;
    }
    if (cached) {
      this.activeLeases.delete(key);
    }

    const lease = await this.store.acquireScopedSecret({
      workerId: this.workerId,
      taskId,
      provider: input.provider,
      scope: expectedScope,
      correlationId,
      ttlSeconds,
    });
    const validated = this.validateReturnedLease(lease, expectedScope, input.provider, nowMs);
    this.activeLeases.set(key, validated);
    return validated;
  }

  async revokeForTask(taskId: string, provider: LlmGatewayProvider): Promise<void> {
    const scope = harnessScopeForProvider(provider);
    const key = this.cacheKey(normalizeIdentifier(taskId, "taskId"), scope);
    const cached = this.activeLeases.get(key);
    if (!cached) return;
    this.activeLeases.delete(key);
    await this.store.revokeLease(cached.leaseId);
  }

  async revokeAll(): Promise<void> {
    const leases = [...this.activeLeases.values()];
    this.activeLeases.clear();
    for (const lease of leases) {
      await this.store.revokeLease(lease.leaseId);
    }
  }

  activeLeaseCount(): number {
    const nowMs = this.now();
    for (const [key, lease] of this.activeLeases.entries()) {
      if (!this.isLeaseReusable(lease, nowMs)) {
        this.activeLeases.delete(key);
      }
    }
    return this.activeLeases.size;
  }
}
