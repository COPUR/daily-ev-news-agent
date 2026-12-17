import type { SocialVaultService } from "../../services/socialVault/service.js";
import type {
  XVaultTokenLease,
  XVaultTokenProviderPort,
} from "../../services/xPublisher/ports.js";

export class SocialVaultTokenProvider implements XVaultTokenProviderPort {
  constructor(private readonly vault: SocialVaultService) {}

  async getValidAccessToken(actorOpId: string): Promise<XVaultTokenLease> {
    return this.vault.getValidAccessToken({
      providerId: "x",
      actorOpId,
    });
  }

  async forceRefreshAccessToken(actorOpId: string): Promise<XVaultTokenLease> {
    await this.vault.refreshConnection({
      providerId: "x",
      actorOpId,
      actorAuthMethod: "worker_lease",
    });
    return this.vault.getValidAccessToken({
      providerId: "x",
      actorOpId,
    });
  }
}
