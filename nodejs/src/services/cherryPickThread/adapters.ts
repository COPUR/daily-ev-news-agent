import { CHERRY_PICK_THREAD_LIMITS, type CherryPickOutboxEvent, type CherryPickThreadResult } from "./types.js";
import type {
  CherryPickThreadOutboxPort,
  CherryPickThreadRepositoryPort,
  XThreadPostPublishInput,
  XThreadPostPublishOutput,
  XThreadTransportPort,
} from "./ports.js";

export function createInMemoryCherryPickThreadPorts(options?: {
  onPublishPost?: (input: XThreadPostPublishInput) => Promise<XThreadPostPublishOutput>;
}) {
  const byIdempotencyKey = new Map<string, CherryPickThreadResult>();
  const events: CherryPickOutboxEvent[] = [];

  const repo: CherryPickThreadRepositoryPort = {
    async findByIdempotencyKey(idempotencyKey) {
      const existing = byIdempotencyKey.get(idempotencyKey);
      return existing ? structuredClone(existing) : null;
    },
    async put(result) {
      byIdempotencyKey.set(result.idempotencyKey, structuredClone(result));
    },
  };

  const outbox: CherryPickThreadOutboxPort = {
    async append(event) {
      if (events.length >= CHERRY_PICK_THREAD_LIMITS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  let drySeq = 0;
  const transport: XThreadTransportPort = {
    async publishPost(input) {
      if (options?.onPublishPost) {
        return options.onPublishPost(input);
      }
      drySeq += 1;
      return {
        postId: `dry-${drySeq}`,
        url: null,
      };
    },
  };

  return {
    repo,
    outbox,
    transport,
    outboxEvents: () => events.map((ev) => structuredClone(ev)),
  };
}
