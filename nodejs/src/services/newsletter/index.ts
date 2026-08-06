import { NewsletterMongooseAdapter } from "../../infrastructure/mongodb/newsletterAdapter.js";
import { NewsletterApplicationService } from "./service.js";
import { NewsletterStoreAdapter } from "./storeAdapter.js";

let singleton: NewsletterApplicationService | null = null;

export function newsletterService() {
  if (!singleton) {
    const storeAdapter = new NewsletterStoreAdapter();
    const mongoAdapter = new NewsletterMongooseAdapter();
    singleton = new NewsletterApplicationService(storeAdapter, mongoAdapter, mongoAdapter);
  }
  return singleton;
}
