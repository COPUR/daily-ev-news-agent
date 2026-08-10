import type { XApprovalPublishingPort } from "../../services/xApproval/ports.js";
import type { XOAuthService } from "../../services/xOAuth/service.js";

export class EditorialXPublishingAdapter implements XApprovalPublishingPort {
  constructor(private readonly oauth: XOAuthService) {}

  preflight() {
    return this.oauth.preflight();
  }

  post(text: string) {
    return this.oauth.publish(text);
  }
}
