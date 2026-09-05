import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("internalAuthBoundary adapter", () => {
  it("delegates auth operations to internalAuth service", async () => {
    const authenticateMock = vi.fn(async () => ({
      token: "jwt-token",
      tokenType: "Bearer" as const,
      expiresInSeconds: 900,
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    }));
    const authorizeMock = vi.fn(async () => ({
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    }));
    const authorizeBearerMock = vi.fn(async () => ({
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    }));
    const logoutMock = vi.fn(async () => ({
      username: "internal-admin",
      jti: "jti-1",
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    }));
    const policyMock = vi.fn(() => ({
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
    }));
    const authenticatePasskeySubjectMock = vi.fn(async () => ({
      token: "passkey-jwt-token",
      tokenType: "Bearer" as const,
      expiresInSeconds: 900,
      issuedAt: "2026-02-26T00:00:00.000Z",
      expiresAt: "2026-02-26T01:00:00.000Z",
    }));
    const service = {
      authenticate: authenticateMock,
      authenticatePasskeySubject: authenticatePasskeySubjectMock,
      authorizeBearerToken: authorizeBearerMock,
      authorizeRequest: authorizeMock,
      logout: logoutMock,
      tokenSessionPolicy: policyMock,
    };

    const mod = await import("../src/services/internalAuthBoundary.js");
    const adapter = new mod.InternalAuthBoundaryAdapter(service as any);
    const request = { headers: { authorization: "Bearer jwt-token" } } as any;

    const auth = await adapter.authenticate("internal-admin", "Passw0rd!123", request);
    const passkeyAuth = await adapter.authenticatePasskeySubject("internal-admin", request);
    const authorized = await adapter.authorizeRequest(request);
    const authorizedBearer = await adapter.authorizeBearerToken("jwt-token");
    const loggedOut = await adapter.logout(request);
    const policy = adapter.tokenSessionPolicy();

    expect(auth.token).toBe("jwt-token");
    expect(passkeyAuth.token).toBe("passkey-jwt-token");
    expect(authorized.username).toBe("internal-admin");
    expect(authorizedBearer.username).toBe("internal-admin");
    expect(loggedOut.jti).toBe("jti-1");
    expect(policy.jwtAlgorithm).toBe("HS256");
    expect(authenticateMock).toHaveBeenCalledWith("internal-admin", "Passw0rd!123", request);
    expect(authenticatePasskeySubjectMock).toHaveBeenCalledWith("internal-admin", request);
    expect(authorizeMock).toHaveBeenCalledWith(request);
    expect(authorizeBearerMock).toHaveBeenCalledWith("jwt-token");
    expect(logoutMock).toHaveBeenCalledWith(request);
    expect(policyMock).toHaveBeenCalledTimes(1);
  });

  it("reuses a singleton boundary adapter instance", async () => {
    const mod = await import("../src/services/internalAuthBoundary.js");
    const first = mod.internalAuthBoundary();
    const second = mod.internalAuthBoundary();
    expect(first).toBe(second);
  });
});
