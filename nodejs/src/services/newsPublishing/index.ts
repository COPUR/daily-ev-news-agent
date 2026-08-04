import { postToX } from "../xPublisher.js";
import { XPostRewriteAgent } from "./agent.js";
import { PrismaNewsPublishingRepository } from "./prismaAdapter.js";
import { NewsPublishingService } from "./service.js";
import { newsPublishingAudit } from "../../adapters/newsPublishingAudit.js";

let singleton: NewsPublishingService | null = null;

export function newsPublishingService(): NewsPublishingService {
  if (!singleton) {
    singleton = new NewsPublishingService(
      new PrismaNewsPublishingRepository(newsPublishingAudit),
      new XPostRewriteAgent(),
      { post: postToX },
    );
  }
  return singleton;
}

export { XPostAgentError, XPostRewriteAgent, parseAndValidateXPost } from "./agent.js";
export { NewsPublishingError, NewsPublishingService, newsPublicationDedupeKey } from "./service.js";
export { extractMediaCandidate, isPrivateNetworkAddress, validatePublicImageUrl } from "./mediaGuardrails.js";
export type * from "./ports.js";
