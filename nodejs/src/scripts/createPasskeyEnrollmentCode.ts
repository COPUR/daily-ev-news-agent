import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";
import { SimpleWebAuthnAdapter } from "../infrastructure/webauthn/simpleWebAuthnAdapter.js";
import { PasskeyAuthApplicationService } from "../services/passkeyAuth/service.js";
import { env } from "../config/env.js";

async function main() {
  await connectToDatabase();
  const service = new PasskeyAuthApplicationService(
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
  const result = await service.createEnrollmentCode({
    origin: env.PUBLIC_BASE_URL || env.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS[0],
    ttlMinutes: Number(process.env.PASSKEY_ENROLLMENT_TTL_MINUTES || 15),
  });
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    username: result.username,
    origin: result.origin,
    enrollmentCode: result.code,
    expiresAt: result.expiresAt,
    dashboardUrl: `${result.origin}/dashboard/`,
  }, null, 2));
  await disconnectFromDatabase();
}

main().catch(async (error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  await disconnectFromDatabase();
  process.exit(1);
});
