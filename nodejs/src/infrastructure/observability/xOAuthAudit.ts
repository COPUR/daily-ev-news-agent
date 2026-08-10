import { logger } from "../../utils/logger.js";

export const xOAuthAudit = {
  connectionStarted(input: {
    expectedUsername: string;
    scopeCount: number;
    expiresAt: string;
  }) {
    logger.info({ provider: "x", ...input }, "x_oauth_connection_started");
  },
  connectionRejected(errorCode: string) {
    logger.warn({ provider: "x", errorCode }, "x_oauth_connection_rejected");
  },
  callbackRejected(errorCode: string) {
    logger.warn({ provider: "x", errorCode }, "x_oauth_callback_rejected");
  },
  callbackFailed(errorCode: string) {
    logger.warn({ provider: "x", errorCode }, "x_oauth_callback_failed");
  },
  callbackCompleted(input: {
    username: string;
    scopeCount: number;
    accessTokenExpiresAt: string | null;
  }) {
    logger.info({ provider: "x", ...input }, "x_oauth_callback_completed");
  },
  tokenRefreshed(input: {
    username: string;
    accessTokenExpiresAt: string;
    refreshedAt: string | null;
  }) {
    logger.info({ provider: "x", ...input }, "x_oauth_token_refreshed");
  },
  tokenRefreshFailed(errorCode: string) {
    logger.warn({ provider: "x", errorCode }, "x_oauth_token_refresh_failed");
  },
  disconnected(expectedUsername: string) {
    logger.info({ provider: "x", expectedUsername }, "x_oauth_disconnected");
  },
};
