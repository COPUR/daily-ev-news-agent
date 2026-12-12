import type {
  XMediaProcessingInfo,
  XPublicMetricsCounts,
  XSpendLedgerEntry,
} from "./types.js";

export interface XVaultTokenLease {
  accessToken: string;
  tokenVersion: number;
  connectionId: string;
}

export interface XVaultTokenProviderPort {
  getValidAccessToken(actorOpId: string): Promise<XVaultTokenLease>;
  forceRefreshAccessToken(actorOpId: string): Promise<XVaultTokenLease>;
}

export interface XMediaAndPostTransportPort {
  initializeMediaUpload(args: {
    accessToken: string;
    totalBytes: number;
    mediaType: string;
    mediaCategory: string;
  }): Promise<{ mediaId: string }>;

  appendMediaChunk(args: {
    accessToken: string;
    mediaId: string;
    segmentIndex: number;
    chunk: Uint8Array;
  }): Promise<void>;

  finalizeMediaUpload(args: {
    accessToken: string;
    mediaId: string;
  }): Promise<{ mediaId: string; processingInfo?: XMediaProcessingInfo }>;

  getMediaUploadStatus(args: {
    accessToken: string;
    mediaId: string;
  }): Promise<{ mediaId: string; processingInfo?: XMediaProcessingInfo }>;

  createTweet(args: {
    accessToken: string;
    text: string;
    mediaIds?: readonly string[];
    replyToTweetId?: string;
    poll?: {
      options: readonly string[];
      durationMinutes: number;
    };
  }): Promise<{ id: string }>;

  getOwnTweetMetrics(args: {
    accessToken: string;
    postId: string;
  }): Promise<{
    id: string;
    createdAt: string | null;
    publicMetrics: XPublicMetricsCounts;
  }>;
}

export interface XBudgetLedgerPort {
  getCumulativeSpendUsd(scope: "test" | "total"): Promise<number>;
  recordSpend(entry: XSpendLedgerEntry): Promise<void>;
}
