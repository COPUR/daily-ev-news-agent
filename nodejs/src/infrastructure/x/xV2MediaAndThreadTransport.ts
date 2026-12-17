import { assertSafeXApiUrl } from "../../services/xPublisher/config.js";
import type { XMediaAndPostTransportPort } from "../../services/xPublisher/ports.js";
import type {
  XMediaProcessingInfo,
  XPublicMetricsCounts,
} from "../../services/xPublisher/types.js";

export class XApiHttpError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "XApiHttpError";
  }
}

export class XV2MediaAndThreadTransport implements XMediaAndPostTransportPort {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    apiBaseUrl: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = assertSafeXApiUrl(options.apiBaseUrl);
    this.timeoutMs = options.timeoutMs ?? 25_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    accessToken: string,
    method: "GET" | "POST",
    pathWithQuery: string,
    body?: { json?: unknown; form?: FormData },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
    };
    let reqBody: BodyInit | undefined;
    if (body?.json !== undefined) {
      headers["Content-Type"] = "application/json";
      reqBody = JSON.stringify(body.json);
    } else if (body?.form !== undefined) {
      reqBody = body.form;
    }

    const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      method,
      headers,
      body: reqBody,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = response.status === 204 ? "" : await response.text().catch(() => "");
    if (!response.ok) {
      throw new XApiHttpError(
        `X v2 request ${method} ${pathWithQuery.split("?")[0]} failed with status ${response.status}`,
        response.status,
      );
    }
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  async initializeMediaUpload(args: {
    accessToken: string;
    totalBytes: number;
    mediaType: string;
    mediaCategory: string;
  }): Promise<{ mediaId: string }> {
    const res = await this.requestJson<{ data?: { id?: string } }>(
      args.accessToken,
      "POST",
      "/2/media/upload/initialize",
      {
        json: {
          media_category: args.mediaCategory,
          media_type: args.mediaType,
          total_bytes: args.totalBytes,
        },
      },
    );
    const mediaId = String(res.data?.id || "").trim();
    if (!mediaId) {
      throw new XApiHttpError("X v2 media initialize returned no media id", 502);
    }
    return { mediaId };
  }

  async appendMediaChunk(args: {
    accessToken: string;
    mediaId: string;
    segmentIndex: number;
    chunk: Uint8Array;
  }): Promise<void> {
    const form = new FormData();
    form.append("segment_index", String(args.segmentIndex));
    form.append(
      "media",
      new Blob([new Uint8Array(args.chunk)], { type: "application/octet-stream" }),
      "chunk.bin",
    );
    await this.requestJson(
      args.accessToken,
      "POST",
      `/2/media/upload/${encodeURIComponent(args.mediaId)}/append`,
      { form },
    );
  }

  async finalizeMediaUpload(args: {
    accessToken: string;
    mediaId: string;
  }): Promise<{ mediaId: string; processingInfo?: XMediaProcessingInfo }> {
    const res = await this.requestJson<{
      data?: {
        id?: string;
        processing_info?: { state?: XMediaProcessingInfo["state"]; check_after_secs?: number };
      };
    }>(
      args.accessToken,
      "POST",
      `/2/media/upload/${encodeURIComponent(args.mediaId)}/finalize`,
    );
    return {
      mediaId: String(res.data?.id || args.mediaId),
      processingInfo: res.data?.processing_info?.state
        ? {
            state: res.data.processing_info.state,
            checkAfterSecs: res.data.processing_info.check_after_secs,
          }
        : undefined,
    };
  }

  async getMediaUploadStatus(args: {
    accessToken: string;
    mediaId: string;
  }): Promise<{ mediaId: string; processingInfo?: XMediaProcessingInfo }> {
    const res = await this.requestJson<{
      data?: {
        id?: string;
        processing_info?: { state?: XMediaProcessingInfo["state"]; check_after_secs?: number };
      };
    }>(
      args.accessToken,
      "GET",
      `/2/media/upload?command=STATUS&media_id=${encodeURIComponent(args.mediaId)}`,
    );
    return {
      mediaId: String(res.data?.id || args.mediaId),
      processingInfo: res.data?.processing_info?.state
        ? {
            state: res.data.processing_info.state,
            checkAfterSecs: res.data.processing_info.check_after_secs,
          }
        : undefined,
    };
  }

  async createTweet(args: {
    accessToken: string;
    text: string;
    mediaIds?: readonly string[];
    replyToTweetId?: string;
    poll?: {
      options: readonly string[];
      durationMinutes: number;
    };
  }): Promise<{ id: string }> {
    const payload: Record<string, unknown> = { text: args.text };
    if (args.mediaIds && args.mediaIds.length > 0) {
      payload.media = { media_ids: [...args.mediaIds] };
    }
    if (args.replyToTweetId) {
      payload.reply = { in_reply_to_tweet_id: args.replyToTweetId };
    }
    if (args.poll) {
      payload.poll = {
        options: [...args.poll.options],
        duration_minutes: args.poll.durationMinutes,
      };
    }
    const res = await this.requestJson<{ data?: { id?: string } }>(
      args.accessToken,
      "POST",
      "/2/tweets",
      { json: payload },
    );
    const id = String(res.data?.id || "").trim();
    if (!id) {
      throw new XApiHttpError("X v2 createTweet returned no tweet id", 502);
    }
    return { id };
  }

  async getOwnTweetMetrics(args: {
    accessToken: string;
    postId: string;
  }): Promise<{
    id: string;
    createdAt: string | null;
    publicMetrics: XPublicMetricsCounts;
  }> {
    const res = await this.requestJson<{
      data?: {
        id?: string;
        created_at?: string;
        public_metrics?: {
          impression_count?: number;
          like_count?: number;
          reply_count?: number;
          retweet_count?: number;
          quote_count?: number;
          bookmark_count?: number;
        };
      };
    }>(
      args.accessToken,
      "GET",
      `/2/tweets/${encodeURIComponent(args.postId)}?tweet.fields=public_metrics,created_at`,
    );
    const pm = res.data?.public_metrics ?? {};
    return {
      id: String(res.data?.id || args.postId),
      createdAt: res.data?.created_at ?? null,
      publicMetrics: {
        impressionCount: Number(pm.impression_count ?? 0),
        likeCount: Number(pm.like_count ?? 0),
        replyCount: Number(pm.reply_count ?? 0),
        repostCount: Number(pm.retweet_count ?? 0),
        quoteCount: Number(pm.quote_count ?? 0),
        bookmarkCount: Number(pm.bookmark_count ?? 0),
      },
    };
  }
}
