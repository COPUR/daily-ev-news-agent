import { env } from "../../config/env.js";
import { postToX } from "../xPublisher.js";
import { XPostRewriteAgent } from "./agent.js";
import { MongooseNewsPublishingRepository } from "./mongooseAdapter.js";
import { NewsPublishingService } from "./service.js";
import { newsPublishingAudit } from "../../adapters/newsPublishingAudit.js";
import { newsletterService } from "../newsletter/index.js";
import { xOAuthService } from "../xOAuth/index.js";
import { channelModeService } from "../channels/index.js";

let singleton: NewsPublishingService | null = null;

export function newsPublishingService(): NewsPublishingService {
  if (!singleton) {
    singleton = new NewsPublishingService(
      new MongooseNewsPublishingRepository(newsPublishingAudit),
      new XPostRewriteAgent(),
      { post: postToX },
      {
        approval: {
          async approveNewsItem(args) {
            await newsletterService().approveNewsItem(args);
          },
        },
        preflight: { check: () => xOAuthService().preflight() },
        publisherMode: env.PUBLISHER_MODE,
        resolvePublisherMode: () => channelModeService().getChannelMode("x"),
        publisherLiveEnabled: env.PUBLISHER_LIVE_ENABLED,
      },
    );
  }
  return singleton;
}

export { XPostAgentError, XPostRewriteAgent, parseAndValidateXPost } from "./agent.js";
export { hitlPreparedPublishConfirmation, hitlPublishConfirmation, NewsPublishingError, NewsPublishingService, newsPublicationDedupeKey } from "./service.js";
export { extractMediaCandidate, isPrivateNetworkAddress, validatePublicImageUrl } from "./mediaGuardrails.js";
export type * from "./ports.js";
