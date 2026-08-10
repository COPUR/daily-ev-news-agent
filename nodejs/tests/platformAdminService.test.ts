import { describe, expect, it, vi } from "vitest";
import type { PlatformAdminAuthPort, PlatformAdminRuntimePort, PlatformAdminSchedulerPort } from "../src/services/platformAdmin/ports.js";
import { PlatformAdminApplicationService, parseSchedulerJobId } from "../src/services/platformAdmin/service.js";

function authPortMock(): PlatformAdminAuthPort {
  return {
    authenticate: vi.fn(async () => ({
      token: "jwt-token",
      tokenType: "Bearer",
      expiresInSeconds: 900,
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    })),
    tokenSessionPolicy: vi.fn(() => ({
      tokenTtlSeconds: 900,
      maxFailedAttempts: 5,
      lockoutSeconds: 300,
      minResponseMs: 250,
      rateLimitWindowSeconds: 60,
      rateLimitMaxRequests: 20,
      rateLimitBlockSeconds: 300,
      requirePrivateNetwork: true,
      issuer: "daily-ev-news-agent.test",
      audience: "internal-api-test",
      jwtAlgorithm: "HS256" as const,
      singleActiveSessionPerUser: true as const,
      revokePreviousTokenOnAuthenticate: true as const,
      revokeTokenOnLogout: true as const,
      validateTokenHashAgainstStore: true as const,
    })),
    authorizeRequest: vi.fn(async () => ({
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    })),
    logout: vi.fn(async () => ({
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    })),
  };
}

function schedulerPortMock(): PlatformAdminSchedulerPort {
  return {
    schedulerStatus: vi.fn(() => ({
      running: true,
      expression: "5 0 * * *",
      timezone: "UTC" as const,
      startedAt: "2026-02-26T00:00:00.000Z",
      hourUtc: 0,
      minuteUtc: 5,
      jobs: [
        {
          id: "daily_pipeline" as const,
          label: "Daily",
          description: "Daily run",
          timezone: "UTC" as const,
          expression: "5 0 * * *",
          enabled: true,
          scheduled: true,
          running: false,
          lastRunAt: null,
          lastRunTrigger: null,
          lastSuccessAt: null,
          lastDurationMs: null,
          lastError: null,
        },
      ],
    })),
    listSchedulerJobs: vi.fn(() => [
      {
        id: "daily_pipeline" as const,
        label: "Daily",
        description: "Daily run",
        timezone: "UTC" as const,
        expression: "5 0 * * *",
        enabled: true,
        scheduled: true,
        running: false,
        lastRunAt: null,
        lastRunTrigger: null,
        lastSuccessAt: null,
        lastDurationMs: null,
        lastError: null,
      },
    ]),
    updateSchedulerJob: vi.fn((jobId, patch) => ({
      id: jobId,
      label: "Daily",
      description: "Daily run",
      timezone: "UTC" as const,
      expression: patch.expression || "5 0 * * *",
      enabled: patch.enabled ?? true,
      scheduled: true,
      running: false,
      lastRunAt: null,
      lastRunTrigger: null,
      lastSuccessAt: null,
      lastDurationMs: null,
      lastError: null,
    })),
    dispatchSchedulerJob: vi.fn(async () => ({
      job: {
        id: "daily_pipeline" as const,
        label: "Daily",
        description: "Daily run",
        timezone: "UTC" as const,
        expression: "5 0 * * *",
        enabled: true,
        scheduled: true,
        running: false,
        lastRunAt: "2026-02-26T00:00:00.000Z",
        lastRunTrigger: "manual" as const,
        lastSuccessAt: "2026-02-26T00:00:01.000Z",
        lastDurationMs: 10,
        lastError: null,
      },
      skipped: false,
      reason: null,
    })),
  };
}

function runtimePortMock(): PlatformAdminRuntimePort {
  return {
    listConfig: vi.fn(() => []),
    updateConfig: vi.fn((key, value) => ({
      key,
      value,
      valueType: "string" as const,
      description: "desc",
      choices: null,
    })),
    listSecrets: vi.fn(async () => []),
    setSecret: vi.fn(async (key) => ({ key, configured: true, maskedPreview: "abc***yz" })),
    clearSecret: vi.fn(async (key) => ({ key, configured: false, maskedPreview: null })),
  };
}

describe("PlatformAdminApplicationService", () => {
  it("returns token/session auth policy from boundary port", () => {
    const auth = authPortMock();
    const service = new PlatformAdminApplicationService(auth, schedulerPortMock(), runtimePortMock(), {
      requireSecretAuth: true,
    });

    const policy = service.authTokenSessionPolicy();
    expect(policy.tokenTtlSeconds).toBe(900);
    expect(policy.singleActiveSessionPerUser).toBe(true);
    expect(policy.jwtAlgorithm).toBe("HS256");
    expect(auth.tokenSessionPolicy).toHaveBeenCalledTimes(1);
  });

  it("parses supported scheduler job ids", () => {
    expect(parseSchedulerJobId("daily_pipeline")).toBe("daily_pipeline");
    expect(parseSchedulerJobId("cpo_sources_hourly")).toBe("cpo_sources_hourly");
    expect(() => parseSchedulerJobId("unknown")).toThrow(/unsupported scheduler job id/i);
  });

  it("returns scheduler overview and dispatches run command", async () => {
    const auth = authPortMock();
    const scheduler = schedulerPortMock();
    const runtime = runtimePortMock();
    const service = new PlatformAdminApplicationService(auth, scheduler, runtime, {
      requireSecretAuth: true,
    });

    const overview = service.listSchedulerJobsOverview();
    expect(overview.total).toBe(1);
    expect(overview.timezone).toBe("UTC");

    const run = await service.runSchedulerJob({ jobIdRaw: "daily_pipeline" });
    expect(run.skipped).toBe(false);
    expect(scheduler.dispatchSchedulerJob).toHaveBeenCalledWith("daily_pipeline");
  });

  it("validates scheduler patch arguments", () => {
    const service = new PlatformAdminApplicationService(
      authPortMock(),
      schedulerPortMock(),
      runtimePortMock(),
      { requireSecretAuth: true },
    );

    expect(() =>
      service.updateSchedulerJob({
        jobIdRaw: "daily_pipeline",
      }),
    ).toThrow(/at least one of expression or enabled/i);

    expect(() =>
      service.updateSchedulerJob({
        jobIdRaw: "daily_pipeline",
        enabledRaw: "maybe",
      }),
    ).toThrow(/enabled must be a boolean-like value/i);

    const updated = service.updateSchedulerJob({
      jobIdRaw: "daily_pipeline",
      enabledRaw: "false",
      expressionRaw: "15 * * * *",
    });
    expect(updated.enabled).toBe(false);
    expect(updated.expression).toBe("15 * * * *");
  });

  it("requires auth for secret access when enabled", async () => {
    const auth = authPortMock();
    const service = new PlatformAdminApplicationService(
      auth,
      schedulerPortMock(),
      runtimePortMock(),
      { requireSecretAuth: true },
    );

    await service.authorizeSecretAdminAccess({ headers: {} } as any);
    expect(auth.authorizeRequest).toHaveBeenCalledTimes(1);
  });

  it("exposes only secret-safe setup readiness without operator authentication", async () => {
    const auth = authPortMock();
    const runtime = runtimePortMock();
    vi.mocked(runtime.listConfig).mockReturnValue([
      {
        key: "LLM_PROVIDER",
        value: "openai",
        valueType: "string",
        description: "provider",
        choices: ["none", "openai"],
      },
    ]);
    vi.mocked(runtime.listSecrets).mockResolvedValue([
      { key: "OPENAI_API_KEY", configured: false, maskedPreview: null },
      { key: "TWITTER_OAUTH2_CLIENT_SECRET", configured: true, maskedPreview: "sec***ret" },
    ]);
    const service = new PlatformAdminApplicationService(
      auth,
      schedulerPortMock(),
      runtime,
      { requireSecretAuth: true },
    );

    await expect(service.publicSetupReadiness()).resolves.toEqual({
      draftGeneration: {
        provider: "openai",
        credentialRequired: true,
        credentialConfigured: false,
        ready: false,
      },
    });
    expect(auth.authorizeRequest).not.toHaveBeenCalled();
  });

  it("rejects a non-ASCII X OAuth client ID before writing to the secret store", async () => {
    const runtime = runtimePortMock();
    const service = new PlatformAdminApplicationService(
      authPortMock(),
      schedulerPortMock(),
      runtime,
      { requireSecretAuth: true },
    );

    await expect(service.setSecret("TWITTER_OAUTH2_CLIENT_ID", "client-\u0445-id"))
      .rejects.toMatchObject({ code: "invalid_x_client_id", statusCode: 400 });
    expect(runtime.setSecret).not.toHaveBeenCalled();
  });
});
