import { describe, expect, it, vi } from "vitest";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { SimpleWebAuthnAdapter } from "../src/infrastructure/webauthn/simpleWebAuthnAdapter.js";
import * as passkeyPorts from "../src/services/passkeyAuth/ports.js";

vi.mock("@simplewebauthn/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@simplewebauthn/server")>();
  return {
    ...actual,
    verifyAuthenticationResponse: vi.fn(),
    verifyRegistrationResponse: vi.fn(),
  };
});

describe("SimpleWebAuthnAdapter error mapping (DEN-90)", () => {
  it("maps SimpleWebAuthn counter regression errors to PasskeyCounterRegressionError (not raw Error -> 500)", async () => {
    vi.mocked(verifyAuthenticationResponse).mockRejectedValueOnce(
      new Error("Response counter value 16 was lower than expected 16"),
    );

    const adapter = new SimpleWebAuthnAdapter();
    await expect(adapter.verifyAuthentication({
      response: { id: "cred-1", rawId: "cred-1", response: {}, type: "public-key" },
      expectedChallenge: "chal",
      expectedOrigin: "http://localhost:18000",
      expectedRpId: "localhost",
      credential: {
        credentialId: "cred-1",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 16,
        username: "owner",
        userHandle: "handle",
        rpId: "localhost",
        displayName: "Key",
        deviceType: "singleDevice",
        backedUp: false,
        transports: ["internal"],
        bootstrapCredential: true,
        createdAt: new Date(),
        lastUsedAt: null,
      },
    })).rejects.toBeInstanceOf((passkeyPorts as any).PasskeyCounterRegressionError);
  });

  it("maps generic WebAuthn assertion errors to PasskeyVerificationFailedError instead of 500", async () => {
    vi.mocked(verifyAuthenticationResponse).mockRejectedValueOnce(
      new Error("Signature verification failed"),
    );

    const adapter = new SimpleWebAuthnAdapter();
    await expect(adapter.verifyAuthentication({
      response: { id: "cred-1", rawId: "cred-1", response: {}, type: "public-key" },
      expectedChallenge: "chal",
      expectedOrigin: "http://localhost:18000",
      expectedRpId: "localhost",
      credential: {
        credentialId: "cred-1",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 16,
        username: "owner",
        userHandle: "handle",
        rpId: "localhost",
        displayName: "Key",
        deviceType: "singleDevice",
        backedUp: false,
        transports: ["internal"],
        bootstrapCredential: true,
        createdAt: new Date(),
        lastUsedAt: null,
      },
    })).rejects.toBeInstanceOf((passkeyPorts as any).PasskeyVerificationFailedError);
  });

  it("maps WebAuthn registration verification errors to PasskeyVerificationFailedError", async () => {
    vi.mocked(verifyRegistrationResponse).mockRejectedValueOnce(
      new Error("Unexpected registration response origin"),
    );

    const adapter = new SimpleWebAuthnAdapter();
    await expect(adapter.verifyRegistration({
      response: { id: "cred-1" },
      expectedChallenge: "chal",
      expectedOrigin: "http://localhost:18000",
      expectedRpId: "localhost",
    })).rejects.toBeInstanceOf((passkeyPorts as any).PasskeyVerificationFailedError);
  });
});
