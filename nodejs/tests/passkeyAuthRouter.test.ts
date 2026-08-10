import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createPasskeyAuthRouter } from "../src/routes/passkeyAuth.js";

function createHarness() {
  const service = {
    status: vi.fn(async (context) => ({ configured: true, configuredCount: 1, ...context, rpId: "localhost" })),
    createRegistrationOptions: vi.fn(async () => ({ challengeId: "registration-id", options: { challenge: "abc" } })),
    verifyRegistration: vi.fn(async () => ({ verified: true, configuredCount: 1 })),
    createAuthenticationOptions: vi.fn(async () => ({ challengeId: "authentication-id", options: { challenge: "def" } })),
    verifyAuthentication: vi.fn(async () => ({ verified: true, username: "internal-admin" })),
  };
  const authorizeRequest = vi.fn(async () => ({ username: "internal-admin" }));
  const issueSession = vi.fn(async () => ({
    token: "jwt-token",
    tokenType: "Bearer" as const,
    expiresInSeconds: 900,
    issuedAt: "2026-08-08T00:00:00.000Z",
    expiresAt: "2026-08-08T00:15:00.000Z",
  }));
  const app = express();
  app.use(express.json());
  app.use(createPasskeyAuthRouter({
    service: service as any,
    enabled: true,
    authorizeRequest,
    issueSession,
    isPrivateRequest: () => true,
  }));
  return { app, service, authorizeRequest, issueSession };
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
      .set("Authorization", "Bearer active-session")
      .send({})
      .expect(200);

    expect(authorizeRequest).toHaveBeenCalledTimes(1);
    expect(service.createRegistrationOptions).toHaveBeenCalledWith(
      { origin: "http://localhost:8000", privateNetwork: true },
      "internal-admin",
    );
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
});
