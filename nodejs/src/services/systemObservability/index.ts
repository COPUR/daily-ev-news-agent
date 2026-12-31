import { MongoSystemObservabilityRepository } from "../../infrastructure/mongodb/systemObservabilityRepository.js";
import { SystemObservabilityService } from "./service.js";

let singleton: SystemObservabilityService | null = null;

export function systemObservabilityService(): SystemObservabilityService {
  if (!singleton) {
    singleton = new SystemObservabilityService(new MongoSystemObservabilityRepository());
  }
  return singleton;
}

export { SystemObservabilityService };
export type { SystemObservabilityQueryPort } from "./ports.js";
