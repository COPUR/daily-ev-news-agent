import { env } from "../../config/env.js";
import { PlatformAdminAuthAdapter, PlatformAdminRuntimeAdapter, PlatformAdminSchedulerAdapter } from "./adapters.js";
import { PlatformAdminApplicationService } from "./service.js";

let singleton: PlatformAdminApplicationService | null = null;

export function platformAdminService() {
  if (!singleton) {
    singleton = new PlatformAdminApplicationService(
      new PlatformAdminAuthAdapter(),
      new PlatformAdminSchedulerAdapter(),
      new PlatformAdminRuntimeAdapter(),
      {
        requireSecretAuth: env.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH,
      },
    );
  }
  return singleton;
}

