import { env } from "../../config/env.js";
import { MongoPasskeyRepository } from "../../infrastructure/mongodb/passkeyRepository.js";
import { SimpleWebAuthnAdapter } from "../../infrastructure/webauthn/simpleWebAuthnAdapter.js";
import { PasskeyAuthApplicationService, PasskeyAuthError } from "./service.js";

let singleton: PasskeyAuthApplicationService | null = null;

export function defaultPasskeyAuthService(): PasskeyAuthApplicationService {
  if (!singleton) {
    singleton = new PasskeyAuthApplicationService(
      new MongoPasskeyRepository(),
      new SimpleWebAuthnAdapter(),
      {
        username: String(env.INTERNAL_AUTH_USERNAME || ""),
        rpName: String(env.INTERNAL_AUTH_PASSKEY_RP_NAME || "Daily EV News Agent"),
        allowedOrigins: env.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS,
        bootstrapEnabled: env.INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED,
        challengeTtlMs: Math.max(
          30_000,
          Math.min(Number(env.INTERNAL_AUTH_PASSKEY_CHALLENGE_TTL_SECONDS || 120) * 1000, 300_000),
        ),
      },
    );
  }
  return singleton;
}

export { PasskeyAuthApplicationService, PasskeyAuthError };
