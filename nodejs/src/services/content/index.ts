import { MongoContentArticleRepository } from "../../infrastructure/mongodb/contentArticleRepository.js";
import { ContentArticleApplicationService } from "./articleService.js";

let articleServiceSingleton: ContentArticleApplicationService | null = null;

export function contentArticleService(): ContentArticleApplicationService {
  if (!articleServiceSingleton) {
    articleServiceSingleton = new ContentArticleApplicationService(new MongoContentArticleRepository());
  }
  return articleServiceSingleton;
}

export * from "./application.js";
export * from "./articlePorts.js";
export * from "./articleService.js";
export * from "./invariants.js";
export * from "./ports.js";
export * from "./types.js";
