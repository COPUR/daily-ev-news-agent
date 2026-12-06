import { randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { PasskeyCredentialConflictError } from "./ports.js";
import type {
  PasskeyAuthorization,
  PasskeyChallengeRecord,
  PasskeyRepositoryPort,
  PasskeySessionAuthorization,
  WebAuthnPort,
} from "./ports.js";

type PasskeyRequestContext = {
  origin: string;
  privateNetwork: boolean;
};

type PasskeyPolicy = {
  username: string;
  rpName: string;
  allowedOrigins: string[];
  bootstrapEnabled: boolean;
  challengeTtlMs: number;
};

export class PasskeyAuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PasskeyAuthError";
  }
}

function requiredString(value: unknown, field: string, maxLength = 2048): string {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new PasskeyAuthError(400, "passkey_invalid_request", `${field} is required`);
  }
  return normalized;
}

function responseCredentialId(response: unknown): string {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new PasskeyAuthError(400, "passkey_invalid_response", "WebAuthn response must be an object");
  }
  return requiredString((response as Record<string, unknown>).id, "response.id", 2048);
}

function normalizedDisplayName(value: unknown): string {
  const normalized = String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  return normalized || "Passkey";
}

export class PasskeyAuthApplicationService {
  private readonly allowedOrigins: Set<string>;

  constructor(
    private readonly repository: PasskeyRepositoryPort,
    private readonly webAuthn: WebAuthnPort,
    private readonly policy: PasskeyPolicy,
  ) {
    this.allowedOrigins = new Set(policy.allowedOrigins.map((origin) => String(origin).replace(/\/+$/, "")));
    if (!policy.username || !policy.rpName || this.allowedOrigins.size === 0) {
      throw new PasskeyAuthError(503, "passkey_unconfigured", "Passkey policy is incomplete");
    }
  }

  private resolveOrigin(rawOrigin: unknown): { origin: string; rpId: string } {
    const origin = requiredString(rawOrigin, "origin", 512).replace(/\/+$/, "");
    if (!this.allowedOrigins.has(origin)) {
      throw new PasskeyAuthError(403, "passkey_origin_not_allowed", "Request origin is not allowed for passkeys");
    }

    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new PasskeyAuthError(400, "passkey_origin_invalid", "Passkey origin is invalid");
    }
    if (parsed.origin !== origin) {
      throw new PasskeyAuthError(400, "passkey_origin_invalid", "Passkey origin must not contain credentials, a path, query, or fragment");
    }
    const rpId = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isIP(rpId) !== 0) {
      throw new PasskeyAuthError(
        403,
        "passkey_domain_required",
        "Passkeys require a domain host; use http://localhost for local access",
      );
    }
    const localhostDevelopmentOrigin = parsed.protocol === "http:" && rpId === "localhost";
    if (parsed.protocol !== "https:" && !localhostDevelopmentOrigin) {
      throw new PasskeyAuthError(403, "passkey_secure_origin_required", "Passkeys require HTTPS or http://localhost");
    }
    return { origin, rpId };
  }

  private async registrationAuthorization(
    context: PasskeyRequestContext,
    authenticatedSession?: PasskeySessionAuthorization,
  ): Promise<{
    authorization: PasskeyAuthorization;
    sessionSubject: string | null;
    sessionJti: string | null;
  }> {
    const credentialCount = await this.repository.countCredentials();
    const normalizedSubject = String(authenticatedSession?.username || "").trim();
    if (normalizedSubject) {
      if (normalizedSubject !== this.policy.username) {
        throw new PasskeyAuthError(403, "passkey_subject_invalid", "Authenticated subject cannot manage this passkey account");
      }
      const sessionJti = requiredString(authenticatedSession?.jti, "session.jti", 256);
      return { authorization: "session", sessionSubject: normalizedSubject, sessionJti };
    }
    if (credentialCount > 0 || !this.policy.bootstrapEnabled) {
      throw new PasskeyAuthError(401, "passkey_enrollment_requires_session", "An authenticated session is required to add a passkey");
    }
    if (!context.privateNetwork) {
      throw new PasskeyAuthError(403, "passkey_private_network_required", "First passkey enrollment requires a private or loopback network");
    }
    return { authorization: "bootstrap", sessionSubject: null, sessionJti: null };
  }

  async status(context: PasskeyRequestContext) {
    const { origin, rpId } = this.resolveOrigin(context.origin);
    const [totalCredentialCount, rpCredentials] = await Promise.all([
      this.repository.countCredentials(),
      this.repository.listCredentialsByRpId(rpId),
    ]);
    const configuredCount = rpCredentials.length;
    return {
      configured: configuredCount > 0,
      configuredCount,
      bootstrapAvailable: totalCredentialCount === 0 && this.policy.bootstrapEnabled && context.privateNetwork,
      origin,
      rpId,
    };
  }

  async createRegistrationOptions(context: PasskeyRequestContext, authenticatedSession?: PasskeySessionAuthorization) {
    const { origin, rpId } = this.resolveOrigin(context.origin);
    const authorization = await this.registrationAuthorization(context, authenticatedSession);
    const existingCredentials = await this.repository.listCredentialsByRpId(rpId);
    const existingUserHandle = await this.repository.findUserHandle(this.policy.username);
    const userHandle = existingUserHandle || randomBytes(32).toString("base64url");
    const generated = await this.webAuthn.generateRegistrationOptions({
      rpName: this.policy.rpName,
      rpId,
      username: this.policy.username,
      userHandle,
      existingCredentials,
    });
    const challengeId = randomUUID();
    const challenge: PasskeyChallengeRecord = {
      id: challengeId,
      ceremony: "registration",
      challenge: generated.challenge,
      origin,
      rpId,
      username: this.policy.username,
      userHandle,
      authorization: authorization.authorization,
      sessionSubject: authorization.sessionSubject,
      sessionJti: authorization.sessionJti,
      expiresAt: new Date(Date.now() + this.policy.challengeTtlMs),
    };
    await this.repository.createChallenge(challenge);
    return { challengeId, options: generated.options };
  }

  async verifyRegistration(input: PasskeyRequestContext & {
    challengeId: unknown;
    response: unknown;
    displayName?: unknown;
    authenticatedSession?: PasskeySessionAuthorization;
  }) {
    const { origin } = this.resolveOrigin(input.origin);
    const challengeId = requiredString(input.challengeId, "challengeId", 128);
    const challenge = await this.repository.consumeChallenge(challengeId, "registration", new Date());
    if (!challenge) {
      throw new PasskeyAuthError(400, "passkey_challenge_invalid", "Passkey challenge is expired, consumed, or invalid");
    }
    if (challenge.origin !== origin) {
      throw new PasskeyAuthError(400, "passkey_origin_mismatch", "Passkey challenge origin mismatch");
    }
    if (challenge.authorization === "bootstrap") {
      if (!this.policy.bootstrapEnabled || !input.privateNetwork) {
        throw new PasskeyAuthError(403, "passkey_bootstrap_forbidden", "Passkey bootstrap is no longer allowed");
      }
      if (await this.repository.countCredentials()) {
        throw new PasskeyAuthError(409, "passkey_bootstrap_already_claimed", "The first passkey has already been registered");
      }
    } else {
      const sessionSubject = String(input.authenticatedSession?.username || "").trim();
      const sessionJti = String(input.authenticatedSession?.jti || "").trim();
      if (!sessionSubject || !sessionJti) {
        throw new PasskeyAuthError(401, "passkey_registration_session_required", "An active session is required to complete passkey enrollment");
      }
      if (
        !challenge.sessionSubject
        || !challenge.sessionJti
        || challenge.sessionSubject !== sessionSubject
        || challenge.sessionJti !== sessionJti
      ) {
        throw new PasskeyAuthError(403, "passkey_registration_session_mismatch", "Passkey enrollment must be completed by the initiating session");
      }
    }

    const verification = await this.webAuthn.verifyRegistration({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRpId: challenge.rpId,
    });
    if (!verification.verified || !verification.credential) {
      throw new PasskeyAuthError(401, "passkey_registration_failed", "Passkey registration verification failed");
    }
    const now = new Date();
    try {
      await this.repository.createCredential({
        ...verification.credential,
        username: challenge.username,
        userHandle: String(challenge.userHandle || ""),
        rpId: challenge.rpId,
        displayName: normalizedDisplayName(input.displayName),
        bootstrapCredential: challenge.authorization === "bootstrap",
        createdAt: now,
        lastUsedAt: null,
      });
    } catch (error) {
      if (!(error instanceof PasskeyCredentialConflictError)) throw error;
      throw new PasskeyAuthError(409, "passkey_registration_conflict", "The passkey could not be registered because it already exists");
    }
    const configuredCount = await this.repository.countCredentials();
    return { verified: true as const, configuredCount };
  }

  async createAuthenticationOptions(context: PasskeyRequestContext) {
    const { origin, rpId } = this.resolveOrigin(context.origin);
    const allowedCredentials = await this.repository.listCredentialsByRpId(rpId);
    if (allowedCredentials.length === 0) {
      throw new PasskeyAuthError(404, "passkey_unconfigured", "No passkey is registered for this origin");
    }
    const generated = await this.webAuthn.generateAuthenticationOptions({ rpId, allowedCredentials });
    const challengeId = randomUUID();
    await this.repository.createChallenge({
      id: challengeId,
      ceremony: "authentication",
      challenge: generated.challenge,
      origin,
      rpId,
      username: this.policy.username,
      userHandle: null,
      authorization: "session",
      sessionSubject: null,
      sessionJti: null,
      expiresAt: new Date(Date.now() + this.policy.challengeTtlMs),
    });
    return { challengeId, options: generated.options };
  }

  async verifyAuthentication(input: PasskeyRequestContext & { challengeId: unknown; response: unknown }) {
    const { origin } = this.resolveOrigin(input.origin);
    const challengeId = requiredString(input.challengeId, "challengeId", 128);
    const challenge = await this.repository.consumeChallenge(challengeId, "authentication", new Date());
    if (!challenge) {
      throw new PasskeyAuthError(400, "passkey_challenge_invalid", "Passkey challenge is expired, consumed, or invalid");
    }
    if (challenge.origin !== origin) {
      throw new PasskeyAuthError(400, "passkey_origin_mismatch", "Passkey challenge origin mismatch");
    }
    const credentialId = responseCredentialId(input.response);
    const credential = await this.repository.findCredential(credentialId);
    if (!credential || credential.rpId !== challenge.rpId || credential.username !== challenge.username) {
      throw new PasskeyAuthError(401, "passkey_credential_unknown", "Passkey credential is not registered");
    }
    const verification = await this.webAuthn.verifyAuthentication({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRpId: challenge.rpId,
      credential,
    });
    if (!verification.verified) {
      throw new PasskeyAuthError(401, "passkey_authentication_failed", "Passkey authentication verification failed");
    }

    // A zero-to-zero counter is valid for authenticators that do not implement
    // signature counters. Once either side is non-zero, the counter must move
    // strictly forward; the repository then compares-and-swaps the exact value
    // that was verified so cloned/concurrent authenticators cannot both win.
    if (
      (credential.counter !== 0 || verification.newCounter !== 0)
      && verification.newCounter <= credential.counter
    ) {
      throw new PasskeyAuthError(401, "passkey_authentication_failed", "Passkey authentication verification failed");
    }
    const usageUpdated = await this.repository.updateCredentialUsage(
      credential.credentialId,
      credential.counter,
      verification.newCounter,
      verification.backedUp,
      new Date(),
    );
    if (!usageUpdated) {
      throw new PasskeyAuthError(401, "passkey_authentication_failed", "Passkey authentication verification failed");
    }
    return { verified: true as const, username: credential.username };
  }
}
