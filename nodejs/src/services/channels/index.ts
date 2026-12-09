import { env } from "../../config/env.js";
import { MongoChannelModeRepository } from "../../infrastructure/mongodb/channelModeAdapter.js";
import { ChannelModeService } from "./service.js";

let singleton: ChannelModeService | null = null;

export function channelModeService(): ChannelModeService {
  if (!singleton) {
    singleton = new ChannelModeService(new MongoChannelModeRepository(), {
      liveEnabled: () => env.PUBLISHER_LIVE_ENABLED,
      defaultXMode: () => env.PUBLISHER_MODE,
    });
  }
  return singleton;
}
