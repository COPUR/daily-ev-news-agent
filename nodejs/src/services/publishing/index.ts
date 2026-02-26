import { newsletterService } from "../newsletter/index.js";
import { generateDailyPost } from "../postGeneration.js";
import { scoreArticle, selectTopArticles } from "../ranking.js";
import { PublishingPrismaAdapter } from "./prismaAdapter.js";
import { PublishingApplicationService } from "./service.js";

let singleton: PublishingApplicationService | null = null;

export function publishingService() {
  if (!singleton) {
    const persistenceAdapter = new PublishingPrismaAdapter();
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
    );
  }
  return singleton;
}
