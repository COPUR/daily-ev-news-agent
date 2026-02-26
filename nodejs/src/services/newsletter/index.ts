import { NewsletterPrismaAdapter } from "./prismaAdapter.js";
import { NewsletterApplicationService } from "./service.js";
import { NewsletterStoreAdapter } from "./storeAdapter.js";

let singleton: NewsletterApplicationService | null = null;

export function newsletterService() {
  if (!singleton) {
    const storeAdapter = new NewsletterStoreAdapter();
    const prismaAdapter = new NewsletterPrismaAdapter();
    singleton = new NewsletterApplicationService(storeAdapter, prismaAdapter, prismaAdapter);
  }
  return singleton;
}
