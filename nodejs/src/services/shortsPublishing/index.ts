import { createMongoShortsPublishingDeps } from "../../infrastructure/mongodb/shortsPublishingRepository.js";
import { channelModeService } from "../channels/index.js";
import { createDefaultShortsAdapters } from "./adapters.js";
import { ShortsPublishingService } from "./service.js";

export function createDefaultShortsPublishingService(): ShortsPublishingService {
  return new ShortsPublishingService(
    createDefaultShortsAdapters(),
    createMongoShortsPublishingDeps({ channelModes: channelModeService() }),
  );
}

export {
  SHORTS_PUBLISHING_ASYNCAPI_CONTRACT,
  SHORTS_PUBLISHING_OPENAPI_CONTRACT,
} from "./contracts.js";
export {
  ShortsPublishError,
  assertShortsPublishApproved,
  assertValidRequestedPlatforms,
  buildShortPackageFromMediaRun,
  buildShortPublicationPackage,
  buildShortsCloudEvent,
  shortsApprovalConfirmationPhrase,
  type ShortsPublishErrorCode,
} from "./domain.js";
export {
  InMemoryShortsIdempotencyStore,
  InMemoryShortsOutbox,
  createDefaultShortsAdapters,
  createDryRunShortsPublisherAdapter,
} from "./adapters.js";
export { ShortsPublishingService } from "./service.js";
export type {
  ShortsChannelModePort,
  ShortsOutboxPort,
  ShortsPublishIdempotencyPort,
  ShortsPublishPersistenceContext,
  ShortsPublisherPort,
} from "./ports.js";
export {
  SHORTS_MAX_DURATION_SECONDS,
  SHORTS_MAX_HOOK_CHARS,
  SHORTS_PLATFORMS,
  SHORTS_PLATFORM_CHANNEL,
  SHORTS_PLATFORM_OFFICIAL_API,
  type CloudEventsHeaders,
  type CloudEventsOutboxRecord,
  type ShortCaptionCue,
  type ShortPackageInput,
  type ShortsDispatchedEventPayload,
  type ShortsPlatform,
  type ShortsPlatformPublishResult,
  type ShortsPublishApproval,
  type ShortsPublishCommand,
  type ShortsPublishResult,
  type ValidatedShortPackage,
} from "./types.js";
