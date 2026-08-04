import axios from "axios";
import crypto from "node:crypto";
import { env } from "../config/env.js";

export class XPublishError extends Error {
  constructor(message: string, public readonly outcome: "failed" | "uncertain" = "failed") {
    super(message);
  }
}

export interface XPublishResult {
  tweetId: string;
  url: string;
  postedAt: string;
}

function requireCredentials() {
  if (!env.TWITTER_API_KEY || !env.TWITTER_API_SECRET || !env.TWITTER_ACCESS_TOKEN || !env.TWITTER_ACCESS_TOKEN_SECRET) {
    throw new XPublishError(
      "X posting is unconfigured. Set TWITTER_API_KEY, TWITTER_API_SECRET, TWITTER_ACCESS_TOKEN, TWITTER_ACCESS_TOKEN_SECRET",
    );
  }
}

function percentEncode(value: string): string {
  return encodeURIComponent(value)
    .replaceAll("!", "%21")
    .replaceAll("*", "%2A")
    .replaceAll("'", "%27")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
}

function randomNonce(bytes = 16): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function buildOAuth1Header(args: {
  method: "GET" | "POST";
  url: string;
  consumerKey: string;
  consumerSecret: string;
  token: string;
  tokenSecret: string;
  timestamp?: string;
  nonce?: string;
}): string {
  const timestamp = args.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = args.nonce ?? randomNonce();

  const baseUrl = new URL(args.url);
  const normalizedUrl = `${baseUrl.protocol}//${baseUrl.host}${baseUrl.pathname}`;

  const oauthParams: Record<string, string> = {
    oauth_consumer_key: args.consumerKey,
    oauth_token: args.token,
    oauth_nonce: nonce,
    oauth_timestamp: timestamp,
    oauth_signature_method: "HMAC-SHA1",
    oauth_version: "1.0",
  };

  // Signature params include OAuth params + query params.
  const allParams: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(oauthParams)) {
    allParams.push([key, value]);
  }
  for (const [key, value] of baseUrl.searchParams.entries()) {
    allParams.push([key, value]);
  }

  allParams.sort((a, b) => {
    if (a[0] === b[0]) return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    return a[0] < b[0] ? -1 : 1;
  });

  const normalizedParams = allParams
    .map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`)
    .join("&");

  const baseString = [
    args.method.toUpperCase(),
    percentEncode(normalizedUrl),
    percentEncode(normalizedParams),
  ].join("&");

  const signingKey = `${percentEncode(args.consumerSecret)}&${percentEncode(args.tokenSecret)}`;
  const signature = crypto.createHmac("sha1", signingKey).update(baseString).digest("base64");
  oauthParams.oauth_signature = signature;

  const headerParams = Object.entries(oauthParams)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
    .join(", ");

  return `OAuth ${headerParams}`;
}

export function buildXPostText(headline: string, contentText: string, language: string): string {
  const heading = (headline || "").trim();
  const firstLine = (contentText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";

  const tag = language === "tr" ? "#TR" : "#EN";
  const text = [heading, firstLine, tag].filter(Boolean).join(" | ").trim();
  if (!text) {
    throw new XPublishError("X post content is empty");
  }
  return text.length <= 280 ? text : `${text.slice(0, 279).trim()}…`;
}

export async function postToX(text: string): Promise<XPublishResult> {
  requireCredentials();

  const payload = text.trim();
  if (!payload) {
    throw new XPublishError("X post content is empty");
  }

  try {
    const createUrl = "https://api.x.com/2/tweets";
    const authHeader = buildOAuth1Header({
      method: "POST",
      url: createUrl,
      consumerKey: env.TWITTER_API_KEY!,
      consumerSecret: env.TWITTER_API_SECRET!,
      token: env.TWITTER_ACCESS_TOKEN!,
      tokenSecret: env.TWITTER_ACCESS_TOKEN_SECRET!,
    });

    const createResponse = await axios.post(
      createUrl,
      { text: payload },
      {
        timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
        },
      },
    );

    const tweetId = String(createResponse.data?.data?.id || "");
    if (!tweetId) {
      throw new XPublishError("X post failed: missing tweet id");
    }

    const verifyUrl = `https://api.x.com/2/tweets/${tweetId}`;
    const verifyAuthHeader = buildOAuth1Header({
      method: "GET",
      url: verifyUrl,
      consumerKey: env.TWITTER_API_KEY!,
      consumerSecret: env.TWITTER_API_SECRET!,
      token: env.TWITTER_ACCESS_TOKEN!,
      tokenSecret: env.TWITTER_ACCESS_TOKEN_SECRET!,
    });
    const verifyResponse = await axios.get(verifyUrl, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: { Authorization: verifyAuthHeader },
    });

    if (!verifyResponse.data?.data?.id) {
      throw new XPublishError("X verification failed: tweet not found");
    }

    const handle = (env.TWITTER_POST_HANDLE || "").replace(/^@/, "");
    const postUrl = handle ? `https://x.com/${handle}/status/${tweetId}` : `https://x.com/i/web/status/${tweetId}`;

    return {
      tweetId,
      url: postUrl,
      postedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof XPublishError) {
      throw error;
    }
    const status = axios.isAxiosError(error) ? Number(error.response?.status || 0) : 0;
    const outcome = status > 0 && status < 500 ? "failed" : "uncertain";
    throw new XPublishError(`X post failed: ${String(error)}`, outcome);
  }
}
