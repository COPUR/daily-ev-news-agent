import { env } from "../config/env.js";

export type XApiV2Operation =
  | "create_post"
  | "get_post"
  | "get_posts_by_ids"
  | "get_user_posts"
  | "delete_post";

export type XApiV2RequestInput = {
  operation: XApiV2Operation;
  text?: unknown;
  postId?: unknown;
  postIds?: unknown;
  userId?: unknown;
  maxResults?: unknown;
  fields?: unknown;
  replyToPostId?: unknown;
  quotePostId?: unknown;
  replySettings?: unknown;
  madeWithAi?: unknown;
};

export type XApiV2Request = {
  operation: XApiV2Operation;
  method: "GET" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  curl: string;
  manualComposerUrl: string | null;
};

const X_API_ORIGIN = "https://api.x.com";
const POST_ID_RE = /^\d{1,19}$/;
const ALLOWED_TWEET_FIELDS = new Set([
  "attachments",
  "author_id",
  "context_annotations",
  "conversation_id",
  "created_at",
  "entities",
  "geo",
  "id",
  "in_reply_to_user_id",
  "lang",
  "public_metrics",
  "referenced_tweets",
  "source",
  "text",
]);
const ALLOWED_REPLY_SETTINGS = new Set(["everyone", "mentionedUsers", "following"]);

export class XApiV2RequestError extends Error {}

function stringValue(value: unknown): string {
  return String(value ?? "").trim();
}

function requirePostId(value: unknown, label: string): string {
  const id = stringValue(value);
  if (!POST_ID_RE.test(id)) {
    throw new XApiV2RequestError(`${label} must be a numeric X Post ID`);
  }
  return id;
}

function parsePostIds(value: unknown): string[] {
  const ids = Array.isArray(value) ? value.map(stringValue) : stringValue(value).split(",").map((item) => item.trim());
  const normalized = [...new Set(ids.filter(Boolean))];
  if (!normalized.length || normalized.length > 100 || normalized.some((id) => !POST_ID_RE.test(id))) {
    throw new XApiV2RequestError("Post IDs must contain between 1 and 100 numeric X Post IDs");
  }
  return normalized;
}

function parseTweetFields(value: unknown): string[] {
  const requested = stringValue(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (requested.some((field) => !ALLOWED_TWEET_FIELDS.has(field))) {
    throw new XApiV2RequestError("One or more requested X Post fields are unsupported");
  }
  return [...new Set(requested)];
}

function parseMaxResults(value: unknown): number {
  const parsed = Number(value ?? 10);
  if (!Number.isInteger(parsed) || parsed < 5 || parsed > 100) {
    throw new XApiV2RequestError("maxResults must be an integer from 5 to 100");
  }
  return parsed;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function buildCurl(method: XApiV2Request["method"], url: string, body: Record<string, unknown> | null): string {
  const continuation = "\\";
  const lines = [
    `curl --request ${method} ${continuation}`,
    `  --url ${shellQuote(url)} ${continuation}`,
    "  --header 'Authorization: Bearer $X_USER_ACCESS_TOKEN'",
  ];
  if (body) {
    lines[lines.length - 1] += ` ${continuation}`;
    lines.push(`  --header 'Content-Type: application/json' ${continuation}`);
    lines.push(`  --data ${shellQuote(JSON.stringify(body))}`);
  }
  return lines.join("\n");
}

function requestFor(
  operation: XApiV2Operation,
  method: XApiV2Request["method"],
  path: string,
  body: Record<string, unknown> | null = null,
  manualComposerUrl: string | null = null,
): XApiV2Request {
  const url = `${X_API_ORIGIN}${path}`;
  return {
    operation,
    method,
    url,
    headers: {
      Authorization: "Bearer $X_USER_ACCESS_TOKEN",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
    curl: buildCurl(method, url, body),
    manualComposerUrl,
  };
}

export function buildXApiV2Request(input: XApiV2RequestInput): XApiV2Request {
  if (!input || typeof input !== "object") {
    throw new XApiV2RequestError("X API v2 request input is required");
  }

  switch (input.operation) {
    case "create_post": {
      const text = stringValue(input.text);
      if (!text) throw new XApiV2RequestError("Post text is required");
      if ([...text].length > env.X_PREMIUM_POST_MAX_CHARACTERS) {
        throw new XApiV2RequestError("Post text exceeds the configured Premium X approval limit");
      }

      const replyToPostId = stringValue(input.replyToPostId);
      const quotePostId = stringValue(input.quotePostId);
      if (replyToPostId && quotePostId) {
        throw new XApiV2RequestError("Choose either reply or quote for a generated request");
      }
      const replySettings = stringValue(input.replySettings);
      if (replySettings && !ALLOWED_REPLY_SETTINGS.has(replySettings)) {
        throw new XApiV2RequestError("replySettings must be everyone, mentionedUsers, or following");
      }

      const body: Record<string, unknown> = { text };
      if (replyToPostId) body.reply = { in_reply_to_tweet_id: requirePostId(replyToPostId, "Reply target") };
      if (quotePostId) body.quote_tweet_id = requirePostId(quotePostId, "Quote target");
      if (replySettings) body.reply_settings = replySettings;
      if (input.madeWithAi === true || input.madeWithAi === "true") body.made_with_ai = true;
      return requestFor(
        "create_post",
        "POST",
        "/2/tweets",
        body,
        `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
      );
    }
    case "get_post": {
      const postId = requirePostId(input.postId, "Post ID");
      const fields = parseTweetFields(input.fields);
      const query = fields.length ? `?tweet.fields=${encodeURIComponent(fields.join(","))}` : "";
      return requestFor("get_post", "GET", `/2/tweets/${postId}${query}`);
    }
    case "get_posts_by_ids": {
      const params = new URLSearchParams({ ids: parsePostIds(input.postIds).join(",") });
      const fields = parseTweetFields(input.fields);
      if (fields.length) params.set("tweet.fields", fields.join(","));
      return requestFor("get_posts_by_ids", "GET", `/2/tweets?${params.toString()}`);
    }
    case "get_user_posts": {
      const userId = requirePostId(input.userId, "User ID");
      const params = new URLSearchParams({ max_results: String(parseMaxResults(input.maxResults)) });
      const fields = parseTweetFields(input.fields);
      if (fields.length) params.set("tweet.fields", fields.join(","));
      return requestFor("get_user_posts", "GET", `/2/users/${userId}/tweets?${params.toString()}`);
    }
    case "delete_post":
      return requestFor("delete_post", "DELETE", `/2/tweets/${requirePostId(input.postId, "Post ID")}`);
    default:
      throw new XApiV2RequestError("Unsupported X API v2 operation");
  }
}
