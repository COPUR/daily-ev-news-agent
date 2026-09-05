import { describe, expect, it, vi } from "vitest";
import { PasskeyAuthApplicationService } from "../src/services/passkeyAuth/service.js";
import { PasskeyCredentialConflictError } from "../src/services/passkeyAuth/ports.js";
import type {
  PasskeyChallengeRecord,
  PasskeyCredentialRecord,
  PasskeyRepositoryPort,
  WebAuthnPort,
} from "../src/services/passkeyAuth/ports.js";

function createHarness(options: { bootstrapEnabled?: boolean; credentials?: PasskeyCredentialRecord[] } = {}) {
  const credentials = [...(options.credentials || [])];
  const challenges = new Map<string, PasskeyChallengeRecord>();
  const repository: PasskeyRepositoryPort = {
    countCredentials: vi.fn(async () => credentials.length),
    findUserHandle: vi.fn(async (username) => credentials.find((item) => item.username === username)?.userHandle || null),
    listCredentialsByRpId: vi.fn(async (rpId) => credentials.filter((item) => item.rpId === rpId)),
    findCredential: vi.fn(async (credentialId) => {
      const credential = credentials.find((item) => item.credentialId === credentialId);
      return credential ? { ...credential, publicKey: new Uint8Array(credential.publicKey) } : null;
    }),
    createCredential: vi.fn(async (credential) => {
      if (credentials.some((item) => item.credentialId === credential.credentialId)) throw new PasskeyCredentialConflictError();
      credentials.push(credential);
    }),
    updateCredentialUsage: vi.fn(async (credentialId, expectedCounter, newCounter, backedUp, usedAt) => {
      const credential = credentials.find((item) => item.credentialId === credentialId);
      if (!credential) throw new Error("missing credential");
      if (credential.counter !== expectedCounter) return false;
      credential.counter = newCounter;
      credential.backedUp = backedUp;
      credential.lastUsedAt = usedAt;
      return true;
    }),
    createChallenge: vi.fn(async (challenge) => {
      challenges.set(challenge.id, challenge);
    }),
    consumeChallenge: vi.fn(async (id, ceremony, now) => {
      const challenge = challenges.get(id) || null;
      challenges.delete(id);
      if (!challenge || challenge.ceremony !== ceremony || challenge.expiresAt <= now) return null;
      return challenge;
    }),
  };
  const webAuthn: WebAuthnPort = {
    generateRegistrationOptions: vi.fn(async () => ({
      options: { challenge: "registration-challenge", user: { id: "opaque-user" } },
      challenge: "registration-challenge",
    })),
    verifyRegistration: vi.fn(async () => ({
      verified: true,
      credential: {
        credentialId: "credential-1",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 0,
        deviceType: "multiDevice",
        backedUp: true,
        transports: ["internal"],
      },
    })),
    generateAuthenticationOptions: vi.fn(async () => ({
      options: { challenge: "authentication-challenge" },
      challenge: "authentication-challenge",
    })),
    verifyAuthentication: vi.fn(async () => ({ verified: true, newCounter: 7, backedUp: true })),
  };
  const service = new PasskeyAuthApplicationService(repository, webAuthn, {
    username: "internal-admin",
    rpName: "Daily EV News Agent",
    allowedOrigins: ["http://localhost:8000", "https://admin.example.test", "http://127.0.0.1:8000"],
    bootstrapEnabled: options.bootstrapEnabled ?? true,
    challengeTtlMs: 120_000,
  });
  return { service, repository, webAuthn, credentials, challenges };
}

const localContext = { origin: "http://localhost:8000", privateNetwork: true };

describe("passkey auth application service", () => {
  it("allows one private-origin first-passkey enrollment and persists an opaque credential", async () => {
    const { service, repository, credentials } = createHarness();

    const issued = await service.createRegistrationOptions(localContext);
    const result = await service.verifyRegistration({
      ...localContext,
      challengeId: issued.challengeId,
      response: { id: "credential-1" },
      displayName: "MacBook Touch ID",
    });

    expect(result).toMatchObject({ verified: true, configuredCount: 1 });
    expect(credentials[0]).toMatchObject({
      credentialId: "credential-1",
      username: "internal-admin",
      rpId: "localhost",
      displayName: "MacBook Touch ID",
      bootstrapCredential: true,
    });
    expect(repository.consumeChallenge).toHaveBeenCalledTimes(1);
  });

  it("rejects bootstrap enrollment when disabled, remote, or a credential already exists", async () => {
    await expect(createHarness({ bootstrapEnabled: false }).service.createRegistrationOptions(localContext))
      .rejects.toMatchObject({ code: "passkey_enrollment_requires_session", statusCode: 401 });
    await expect(createHarness().service.createRegistrationOptions({ ...localContext, privateNetwork: false }))
      .rejects.toMatchObject({ code: "passkey_private_network_required", statusCode: 403 });

    const existing = createHarness({ credentials: [credentialFixture()] });
    await expect(existing.service.createRegistrationOptions(localContext))
      .rejects.toMatchObject({ code: "passkey_enrollment_requires_session", statusCode: 401 });
    await expect(existing.service.createRegistrationOptions(
      localContext,
      { username: "internal-admin", jti: "session-a" },
    )).resolves.toHaveProperty("challengeId");
  });

  it("binds later enrollment to the initiating subject and live session identifier", async () => {
    const first = createHarness({ credentials: [credentialFixture()] });
    const issuedWithoutSession = await first.service.createRegistrationOptions(
      localContext,
      { username: "internal-admin", jti: "session-a" },
    );
    await expect(first.service.verifyRegistration({
      ...localContext,
      challengeId: issuedWithoutSession.challengeId,
      response: { id: "credential-1" },
    })).rejects.toMatchObject({ code: "passkey_registration_session_required", statusCode: 401 });

    const second = createHarness({ credentials: [credentialFixture()] });
    const issuedForSessionA = await second.service.createRegistrationOptions(
      localContext,
      { username: "internal-admin", jti: "session-a" },
    );
    await expect(second.service.verifyRegistration({
      ...localContext,
      challengeId: issuedForSessionA.challengeId,
      response: { id: "credential-1" },
      authenticatedSession: { username: "internal-admin", jti: "session-b" },
    })).rejects.toMatchObject({ code: "passkey_registration_session_mismatch", statusCode: 403 });

    const third = createHarness({ credentials: [credentialFixture()] });
    const issuedForLiveSession = await third.service.createRegistrationOptions(
      localContext,
      { username: "internal-admin", jti: "session-live" },
    );
    await expect(third.service.verifyRegistration({
      ...localContext,
      challengeId: issuedForLiveSession.challengeId,
      response: { id: "credential-1" },
      authenticatedSession: { username: "internal-admin", jti: "session-live" },
    })).resolves.toMatchObject({ verified: true, configuredCount: 2 });
  });

  it("binds challenges to the exact origin and consumes them to block replay", async () => {
    const { service } = createHarness();
    const issued = await service.createRegistrationOptions(localContext);

    await expect(service.verifyRegistration({
      ...localContext,
      origin: "https://admin.example.test",
      challengeId: issued.challengeId,
      response: { id: "credential-1" },
    })).rejects.toMatchObject({ code: "passkey_origin_mismatch", statusCode: 400 });

    await expect(service.verifyRegistration({
      ...localContext,
      challengeId: issued.challengeId,
      response: { id: "credential-1" },
    })).rejects.toMatchObject({ code: "passkey_challenge_invalid", statusCode: 400 });
  });

  it("maps only repository credential conflicts to a stable HTTP conflict", async () => {
    const { service, repository } = createHarness();
    const issued = await service.createRegistrationOptions(localContext);
    vi.mocked(repository.createCredential).mockRejectedValueOnce(new PasskeyCredentialConflictError());

    await expect(service.verifyRegistration({
      ...localContext,
      challengeId: issued.challengeId,
      response: { id: "credential-1" },
    })).rejects.toMatchObject({ code: "passkey_registration_conflict", statusCode: 409 });
  });

  it("verifies a discoverable credential and updates its signature counter", async () => {
    const registeredCredential = credentialFixture();
    const { service, repository, webAuthn } = createHarness({ credentials: [registeredCredential] });
    const issued = await service.createAuthenticationOptions(localContext);
    expect(webAuthn.generateAuthenticationOptions).toHaveBeenCalledWith({
      rpId: "localhost",
      allowedCredentials: [registeredCredential],
    });
    const result = await service.verifyAuthentication({
      ...localContext,
      challengeId: issued.challengeId,
      response: { id: "credential-existing" },
    });

    expect(result).toEqual({ verified: true, username: "internal-admin" });
    expect(repository.updateCredentialUsage).toHaveBeenCalledWith(
      "credential-existing",
      2,
      7,
      true,
      expect.any(Date),
    );
  });

  it("allows only one concurrent authentication to advance a signature counter", async () => {
    const { service, webAuthn } = createHarness({ credentials: [credentialFixture()] });
    const first = await service.createAuthenticationOptions(localContext);
    const second = await service.createAuthenticationOptions(localContext);
    let verificationCount = 0;
    let releaseVerifications!: () => void;
    const bothVerifying = new Promise<void>((resolve) => {
      releaseVerifications = resolve;
    });
    vi.mocked(webAuthn.verifyAuthentication).mockImplementation(async () => {
      verificationCount += 1;
      if (verificationCount === 2) releaseVerifications();
      await bothVerifying;
      return { verified: true, newCounter: 7, backedUp: true };
    });

    const results = await Promise.allSettled([
      service.verifyAuthentication({
        ...localContext,
        challengeId: first.challengeId,
        response: { id: "credential-existing" },
      }),
      service.verifyAuthentication({
        ...localContext,
        challengeId: second.challengeId,
        response: { id: "credential-existing" },
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "passkey_authentication_failed", statusCode: 401 },
    });
  });

  it("accepts a zero-to-zero counter for counterless authenticators", async () => {
    const counterless = { ...credentialFixture(), counter: 0 };
    const { service, repository, webAuthn } = createHarness({ credentials: [counterless] });
    vi.mocked(webAuthn.verifyAuthentication).mockResolvedValueOnce({
      verified: true,
      newCounter: 0,
      backedUp: true,
    });
    const issued = await service.createAuthenticationOptions(localContext);

    await expect(service.verifyAuthentication({
      ...localContext,
      challengeId: issued.challengeId,
      response: { id: "credential-existing" },
    })).resolves.toEqual({ verified: true, username: "internal-admin" });
    expect(repository.updateCredentialUsage).toHaveBeenCalledWith(
      "credential-existing",
      0,
      0,
      true,
      expect.any(Date),
    );
  });

  it("returns a non-sensitive status projection", async () => {
    const { service } = createHarness({ credentials: [credentialFixture()] });
    await expect(service.status(localContext)).resolves.toEqual({
      configured: true,
      configuredCount: 1,
      bootstrapAvailable: false,
      origin: "http://localhost:8000",
      rpId: "localhost",
    });
  });

  it("reports credential readiness for the active RP ID without reopening global bootstrap", async () => {
    const { service } = createHarness({ credentials: [credentialFixture()] });
    await expect(service.status({ origin: "https://admin.example.test", privateNetwork: true })).resolves.toEqual({
      configured: false,
      configuredCount: 0,
      bootstrapAvailable: false,
      origin: "https://admin.example.test",
      rpId: "admin.example.test",
    });
  });

  it("rejects an IP-address RP origin before issuing browser options", async () => {
    const { service, webAuthn } = createHarness();

    await expect(service.createRegistrationOptions({
      origin: "http://127.0.0.1:8000",
      privateNetwork: true,
    })).rejects.toMatchObject({ code: "passkey_domain_required", statusCode: 403 });
    expect(webAuthn.generateRegistrationOptions).not.toHaveBeenCalled();
  });
});

function credentialFixture(): PasskeyCredentialRecord {
  return {
    credentialId: "credential-existing",
    publicKey: new Uint8Array([4, 5, 6]),
    counter: 2,
    username: "internal-admin",
    userHandle: "opaque-user-handle",
    rpId: "localhost",
    displayName: "Existing passkey",
    deviceType: "multiDevice",
    backedUp: true,
    transports: ["internal"],
    bootstrapCredential: true,
    createdAt: new Date("2026-08-08T00:00:00.000Z"),
    lastUsedAt: null,
  };
}
