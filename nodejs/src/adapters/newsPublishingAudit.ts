import { logger } from "../utils/logger.js";
import type { NewsPublishingAuditPort } from "../services/newsPublishing/ports.js";

export const newsPublishingAudit: NewsPublishingAuditPort = {
  warning(context, message) {
    logger.warn(context, message);
  },
};
