import { env } from "../../config/env.js";
import { resolveExpectedXUsername } from "../../config/xAccount.js";
import { OpenBaoTransitBackend } from "../../infrastructure/security/envelopeVaultCrypto.js";
import {
  MongoEnvelopeSecretsBackend,
  MongooseSocialVaultRefreshLease,
  MongooseSocialVaultRepository,
} from "../../infrastructure/mongodb/socialVaultRepository.js";
import { XSocialAuthProvider } from "../../infrastructure/x/xSocialProvider.js";
import type { SecretsBackendPort, SocialProviderId } from "./ports.js";
import { SocialVaultService } from "./service.js";

let singleton: SocialVaultService | null = null;

function createSecretsBackend(): SecretsBackendPort {
  const backendMode = String(process.env.VAULT_BACKEND || "envelope-aes-gcm").trim().toLowerCase();
  if (backendMode === "openbao") {
    return new OpenBaoTransitBackend({
      addr: String(process.env.OPENBAO_ADDR || ""),
      token: String(process.env.OPENBAO_TOKEN || ""),
    });
  }
  return new MongoEnvelopeSecretsBackend();
}

function resolveFeatureFlags(): Partial<Record<SocialProviderId, boolean>> {
  const boolFlag = (name: string, fallback: boolean) => {
    const raw = process.env[name];
    if (raw === undefined) return fallback;
    return String(raw).trim().toLowerCase() === "true";
  };
  return {
    x: boolFlag("SOCIAL_PROVIDER_X_ENABLED", true),
    youtube: boolFlag("SOCIAL_PROVIDER_YOUTUBE_ENABLED", false),
    meta_instagram: boolFlag("SOCIAL_PROVIDER_META_INSTAGRAM_ENABLED", false),
    meta_facebook: boolFlag("SOCIAL_PROVIDER_META_FACEBOOK_ENABLED", false),
    linkedin: boolFlag("SOCIAL_PROVIDER_LINKEDIN_ENABLED", false),
    tiktok: boolFlag("SOCIAL_PROVIDER_TIKTOK_ENABLED", false),
    threads: boolFlag("SOCIAL_PROVIDER_THREADS_ENABLED", false),
    bluesky: boolFlag("SOCIAL_PROVIDER_BLUESKY_ENABLED", false),
    mastodon: boolFlag("SOCIAL_PROVIDER_MASTODON_ENABLED", false),
    telegram: boolFlag("SOCIAL_PROVIDER_TELEGRAM_ENABLED", false),
  };
}

export function socialVaultService(): SocialVaultService {
  if (!singleton) {
    singleton = new SocialVaultService({
      repository: new MongooseSocialVaultRepository(),
      secretsBackend: createSecretsBackend(),
      refreshLease: new MongooseSocialVaultRefreshLease(),
      providers: [new XSocialAuthProvider()],
      featureFlags: resolveFeatureFlags(),
      expectedXUserId: String(process.env.EXPECTED_X_USER_ID || "").trim() || undefined,
      expectedXHandle: `@${resolveExpectedXUsername()}`,
      configResolver: () => ({
        x: {
          clientId: String(env.TWITTER_OAUTH2_CLIENT_ID || ""),
          clientSecret: String(env.TWITTER_OAUTH2_CLIENT_SECRET || ""),
          redirectUri: String(env.TWITTER_OAUTH2_REDIRECT_URI || ""),
        },
      }),
    });
  }
  return singleton;
}

export { SocialVaultService, VaultError, ALL_SOCIAL_PROVIDERS, OAUTH1A_RETIREMENT_CUTOFF_ISO } from "./service.js";
