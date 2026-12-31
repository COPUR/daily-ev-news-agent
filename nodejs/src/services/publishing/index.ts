import { newsletterService } from "../newsletter/index.js";
import { MongooseEditorialHarnessLedger } from "../../infrastructure/mongodb/editorialHarnessLedger.js";
import { MongoPublishingQueryRepository } from "../../infrastructure/mongodb/publishingQueryRepository.js";
import { EditorialShadowRunner } from "../editorialHarness/index.js";
import { llmGateway } from "../llmGateway/index.js";
import { generateDailyPost } from "../postGeneration.js";
import { scoreArticle, selectTopArticles } from "../ranking.js";
import { PublishingMongooseAdapter } from "./mongooseAdapter.js";
import { PublishingQueryService } from "./queryService.js";
import { PublishingApplicationService } from "./service.js";

let singleton: PublishingApplicationService | null = null;
let querySingleton: PublishingQueryService | null = null;

export function publishingService() {
  if (!singleton) {
    const persistenceAdapter = new PublishingMongooseAdapter();
    singleton = new PublishingApplicationService(
      persistenceAdapter,
      {
        scoreArticle,
        selectTopArticles,
      },
      {
        generateDailyPost,
      },
      {
        async upsertPipelineDraft(args) {
          await newsletterService().upsertPipelineDraft(args);
        },
      },
      new EditorialShadowRunner(llmGateway(), new MongooseEditorialHarnessLedger()),
    );
  }
  return singleton;
}

export function publishingQueryService(): PublishingQueryService {
  if (!querySingleton) {
    querySingleton = new PublishingQueryService(new MongoPublishingQueryRepository());
  }
  return querySingleton;
}

export { PublishingQueryService };
