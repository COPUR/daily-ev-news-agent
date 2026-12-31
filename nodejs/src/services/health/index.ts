import { MongoHealthReadinessRepository } from "../../infrastructure/mongodb/healthReadinessRepository.js";
import { HealthApplicationService } from "./service.js";

let singleton: HealthApplicationService | null = null;

export function healthApplicationService(): HealthApplicationService {
  if (!singleton) {
    singleton = new HealthApplicationService(new MongoHealthReadinessRepository());
  }
  return singleton;
}

export { HealthApplicationService };
export type { HealthReadinessPort } from "./ports.js";
