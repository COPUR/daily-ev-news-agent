import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createPasskeyAuthRouter } from "../src/routes/passkeyAuth.js";
import { InternalAuthError } from "../src/services/internalAuth.js";
import { PasskeyAuthError } from "../src/services/passkeyAuth/service.js";
import { logger } from "../src/utils/logger.js";

function createHarness() {
  const service = {
    status: vi.fn(async (context) => ({ configured: true, configuredCount: 1, ...context, rpId: "localhost" })),
    createRegistrationOptions: vi.fn(async () => ({ challengeId: "registration-id", options: { challenge: "abc" } })),
    verifyRegistration: vi.fn(async () => ({ verified: true, configuredCount: 1 })),
    createAuthenticationOptions: vi.fn(async () => ({ challengeId: "authentication-id", options: { challenge: "def" } })),
    verifyAuthentication: vi.fn(async () => ({ verified: true, username: "internal-admin" })),
  };
  const authorizeRequest = vi.fn(async () => ({
    username: "internal-admin",
    jti: "session-jti",
    issuedAt: new Date("2026-08-08T00:00:00.000Z"),
    expiresAt: new Date("2026-08-08T00:15:00.000Z"),
  }));
  const issueSession = vi.fn(async () => ({
    token: "jwt-token",
    tokenType: "Bearer" as const,
    expiresInSeconds: 900,
    issuedAt: "2026-08-08T00:00:00.000Z",
    expiresAt: "2026-08-08T00:15:00.000Z",
  }));
  const assertStatusRequestAllowed = vi.fn();
  const assertCeremonyRequestAllowed = vi.fn();
  const app = express();
  app.use(express.json());
  app.use(createPasskeyAuthRouter({
    service: service as any,
    enabled: true,
    authorizeRequest,
    issueSession,
    isPrivateRequest: () => true,
    assertStatusRequestAllowed,
    assertCeremonyRequestAllowed,
  }));
  return {
    app,
    service,
    authorizeRequest,
    issueSession,
    assertStatusRequestAllowed,
    assertCeremonyRequestAllowed,
  };
}

describe("passkey auth router", () => {
  it("returns status using an exact browser origin", async () => {
    const { app, service } = createHarness();
    const response = await request(app)
      .get("/auth/passkeys/status")
      .set("Referer", "http://localhost:8000/dashboard/")
      .expect(200);

    expect(response.body).toMatchObject({ configured: true, configuredCount: 1 });
    expect(service.status).toHaveBeenCalledWith({ origin: "http://localhost:8000", privateNetwork: true });
  });

  it("accepts an explicit dashboard origin for read-only status when referrer policy strips Referer", async () => {
    const { app, service } = createHarness();
    await request(app)
      .get("/auth/passkeys/status")
      .set("X-Passkey-Origin", "http://localhost:8000")
      .expect(200);

    expect(service.status).toHaveBeenCalledWith({ origin: "http://localhost:8000", privateNetwork: true });
  });

  it("rate-limits status before any passkey repository-backed read", async () => {
    const { app, service, assertStatusRequestAllowed, assertCeremonyRequestAllowed } = createHarness();
    assertStatusRequestAllowed.mockImplementation(() => {
      throw new PasskeyAuthError(
        429,
        "passkey_status_rate_limited",
        "Passkey status rate limit exceeded. Retry in 30s",
      );
    });

    await request(app)
      .get("/auth/passkeys/status")
      .set("Origin", "http://localhost:8000")
      .expect(429)
      .expect("Retry-After", "30")
      .expect(({ body }) => expect(body.code).toBe("passkey_status_rate_limited"));

    expect(service.status).not.toHaveBeenCalled();
    expect(assertCeremonyRequestAllowed).not.toHaveBeenCalled();
  });

  it("requires a valid origin on every ceremony", async () => {
    const { app } = createHarness();
    await request(app)
      .post("/auth/passkeys/authentication/options")
      .send({})
      .expect(400)
      .expect(({ body }) => expect(body.code).toBe("passkey_origin_required"));
  });

  it("binds additional registration options to the bearer subject", async () => {
    const { app, service, authorizeRequest } = createHarness();
    await request(app)
      .post("/auth/passkeys/registration/options")
      .set("Origin", "http://localhost:8000")
      .set("X-Internal-Authorization", "Bearer active-session")
      .send({})
      .expect(200);

    expect(authorizeRequest).toHaveBeenCalledTimes(1);
    expect(service.createRegistrationOptions).toHaveBeenCalledWith(
      { origin: "http://localhost:8000", privateNetwork: true },
      { username: "internal-admin", jti: "session-jti" },
    );
  });

  it("re-authorizes and binds registration verification to the initiating session", async () => {
    const { app, service, authorizeRequest } = createHarness();
    await request(app)
      .post("/auth/passkeys/registration/verify")
      .set("Origin", "http://localhost:8000")
      .set("X-Internal-Authorization", "Bearer active-session")
      .send({ challengeId: "registration-id", response: { id: "credential-id" } })
      .expect(200);

    expect(authorizeRequest).toHaveBeenCalledTimes(1);
    expect(service.verifyRegistration).toHaveBeenCalledWith(expect.objectContaining({
      authenticatedSession: { username: "internal-admin", jti: "session-jti" },
    }));
  });

  it("does not verify an enrollment after its bearer has been revoked", async () => {
    const { app, service, authorizeRequest } = createHarness();
    authorizeRequest.mockRejectedValueOnce(new InternalAuthError(
      401,
      "internal_auth_token_revoked",
      "Session is no longer active",
    ));

    await request(app)
      .post("/auth/passkeys/registration/verify")
      .set("Origin", "http://localhost:8000")
      .set("X-Internal-Authorization", "Bearer revoked-session")
      .send({ challengeId: "registration-id", response: { id: "credential-id" } })
      .expect(401)
      .expect(({ body }) => expect(body.code).toBe("internal_auth_token_revoked"));

    expect(service.verifyRegistration).not.toHaveBeenCalled();
  });

  it("keeps first-passkey bootstrap verification distinct from session enrollment", async () => {
    const { app, service, authorizeRequest } = createHarness();
    await request(app)
      .post("/auth/passkeys/registration/verify")
      .set("Origin", "http://localhost:8000")
      .send({ challengeId: "registration-id", response: { id: "credential-id" } })
      .expect(200);

    expect(authorizeRequest).not.toHaveBeenCalled();
    expect(service.verifyRegistration).toHaveBeenCalledWith(expect.objectContaining({
      authenticatedSession: undefined,
    }));
  });

  it("issues the existing internal JWT only after a verified passkey assertion", async () => {
    const { app, issueSession } = createHarness();
    const response = await request(app)
      .post("/auth/passkeys/authentication/verify")
      .set("Origin", "http://localhost:8000")
      .send({ challengeId: "authentication-id", response: { id: "credential-id" } })
      .expect(200);

    expect(issueSession).toHaveBeenCalledWith("internal-admin", expect.anything());
    expect(response.body).toMatchObject({ verified: true, username: "internal-admin", token: "jwt-token" });
  });

  it("rejects rate-limited ceremonies before creating a database challenge", async () => {
    const { app, service, assertCeremonyRequestAllowed } = createHarness();
    assertCeremonyRequestAllowed.mockImplementation(() => {
      throw new PasskeyAuthError(
        429,
        "passkey_rate_limited",
        "Passkey ceremony rate limit exceeded. Retry in 60s",
      );
    });

    await request(app)
      .post("/auth/passkeys/authentication/options")
      .set("Origin", "http://localhost:8000")
      .send({})
      .expect(429)
      .expect("Retry-After", "60")
      .expect(({ body }) => expect(body.code).toBe("passkey_rate_limited"));

    expect(service.createAuthenticationOptions).not.toHaveBeenCalled();
  });

  it("returns a fixed 500 and redacts unexpected authentication failures", async () => {
    const { app, service, issueSession } = createHarness();
    const sensitiveFailure = "database failed with password=correct-horse-battery-staple";
    service.verifyAuthentication.mockRejectedValueOnce(Object.assign(new Error(sensitiveFailure), {
      statusCode: 418,
      code: "attacker_controlled_code",
    }));
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const response = await request(app)
      .post("/auth/passkeys/authentication/verify")
      .set("Origin", "http://localhost:8000")
      .set("X-Request-Id", "passkey-test-request")
      .send({ challengeId: "authentication-id", response: { id: "credential-id" } })
      .expect(500);

    expect(response.body).toEqual({
      detail: "Passkey request failed",
      code: "passkey_internal_error",
    });
    expect(response.text).not.toContain(sensitiveFailure);
    expect(response.text).not.toContain("attacker_controlled_code");
    expect(issueSession).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "passkey-test-request",
        error: "[REDACTED]",
      }),
      "passkey_route_unexpected_failure",
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(sensitiveFailure);
    errorLog.mockRestore();
  });

  it("defers default passkey policy validation until a passkey route is called", async () => {
    const disabledApp = express();
    disabledApp.use(createPasskeyAuthRouter({ enabled: false }));
    await request(disabledApp)
      .get("/auth/passkeys/status")
      .set("Origin", "http://localhost:8000")
      .expect(404)
      .expect(({ body }) => expect(body.code).toBe("passkey_disabled"));

    const unconfiguredApp = express();
    unconfiguredApp.use(createPasskeyAuthRouter({ enabled: true }));
    await request(unconfiguredApp)
      .get("/auth/passkeys/status")
      .set("Origin", "http://localhost:8000")
      .expect(503)
      .expect(({ body }) => expect(body.code).toBe("passkey_unconfigured"));

    await request(unconfiguredApp)
      .post("/auth/passkeys/authentication/options")
      .set("Origin", "http://localhost:8000")
      .send({})
      .expect(503)
      .expect(({ body }) => expect(body.code).toBe("passkey_unconfigured"));
  });

  it("rejects missing or malformed origins on passkey status", async () => {
    const { app } = createHarness();
    await request(app)
      .get("/auth/passkeys/status")
      .expect(400)
      .expect(({ body }) => expect(body.code).toBe("passkey_origin_required"));

    await request(app)
      .get("/auth/passkeys/status")
      .set("Referer", "not-a-valid-url")
      .expect(400)
      .expect(({ body }) => expect(body.code).toBe("passkey_origin_invalid"));
  });

  it("enforces fresh passkey session and no-store header on POST /auth/passkeys/step-up", async () => {
    const { app, authorizeRequest } = createHarness();

    authorizeRequest.mockResolvedValueOnce({
      username: "internal-admin",
      jti: "pw-jti",
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 900_000),
      authenticationMethod: "password",
    } as any);
    await request(app)
      .post("/auth/passkeys/step-up")
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("passkey_stepup_required"));

    authorizeRequest.mockResolvedValueOnce({
      username: "internal-admin",
      jti: "stale-jti",
      issuedAt: new Date(Date.now() - 600_000),
      expiresAt: new Date(Date.now() + 300_000),
      authenticationMethod: "passkey",
    } as any);
    await request(app)
      .post("/auth/passkeys/step-up")
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("passkey_stepup_required"));

    authorizeRequest.mockResolvedValueOnce({
      username: "internal-admin",
      jti: "fresh-jti",
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 900_000),
      authenticationMethod: "passkey",
    } as any);
    const res = await request(app).post("/auth/passkeys/step-up").expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.ok).toBe(true);
    expect(res.body.authenticationMethod).toBe("passkey");
    expect(res.body.stepUpFreshSeconds).toBeGreaterThan(0);
  });
});
