import { newsletterService } from "../newsletter/index.js";
import { MongooseEditorialHarnessLedger } from "../../infrastructure/mongodb/editorialHarnessLedger.js";
import { EditorialShadowRunner } from "../editorialHarness/index.js";
import { llmGateway } from "../llmGateway/index.js";
import { generateDailyPost } from "../postGeneration.js";
import { scoreArticle, selectTopArticles } from "../ranking.js";
import { PublishingMongooseAdapter } from "./mongooseAdapter.js";
import { PublishingApplicationService } from "./service.js";

let singleton: PublishingApplicationService | null = null;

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
