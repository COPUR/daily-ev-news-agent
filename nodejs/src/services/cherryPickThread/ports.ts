import type {
  CherryPickOutboxEvent,
  CherryPickThreadResult,
} from "./types.js";

export interface CherryPickThreadRepositoryPort {
  findByIdempotencyKey(idempotencyKey: string): Promise<CherryPickThreadResult | null>;
  put(result: CherryPickThreadResult): Promise<void>;
}

export interface CherryPickThreadOutboxPort {
  append(event: CherryPickOutboxEvent): Promise<void>;
}

export type XThreadPostPublishInput = {
  runId: string;
  postIndex: number;
  text: string;
  replyToPostId: string | null;
  dryRun: boolean;
};

export type XThreadPostPublishOutput = {
  postId: string;
  url: string | null;
};

export interface XThreadTransportPort {
  publishPost(input: XThreadPostPublishInput): Promise<XThreadPostPublishOutput>;
}
