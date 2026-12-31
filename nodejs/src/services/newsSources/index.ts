import { MongoNewsSourcesRepository } from "../../infrastructure/mongodb/newsSourcesRepository.js";
import { NewsSourceApplicationError, NewsSourcesApplicationService } from "./service.js";

let singleton: NewsSourcesApplicationService | null = null;

export function newsSourcesService(): NewsSourcesApplicationService {
  if (!singleton) {
    singleton = new NewsSourcesApplicationService(new MongoNewsSourcesRepository());
  }
  return singleton;
}

export { NewsSourceApplicationError, NewsSourcesApplicationService };
export type { NewsSourcesRepositoryPort } from "./ports.js";
