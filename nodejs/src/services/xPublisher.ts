import axios from "axios";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { buildXApiV2Request } from "./xApiV2.js";
import { XOAuthError, xOAuthService } from "./xOAuth/index.js";
import { XPublishError } from "./xPublishError.js";

export { XPublishError } from "./xPublishError.js";

export interface XPublishResult {
  tweetId: string;
  url: string;
  postedAt: string;
}

function hasOAuth1Credentials() {
  return Boolean(env.TWITTER_API_KEY && env.TWITTER_API_SECRET && env.TWITTER_ACCESS_TOKEN && env.TWITTER_ACCESS_TOKEN_SECRET);
}

function requireCredentials() {
  if (!env.TWITTER_USER_ACCESS_TOKEN && !hasOAuth1Credentials()) {
    throw new XPublishError(
      "X posting is unconfigured. Set TWITTER_USER_ACCESS_TOKEN or the OAuth 1.0a API/access token pair",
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

function buildXAuthorizationHeader(method: "GET" | "POST", url: string): string {
  if (env.TWITTER_USER_ACCESS_TOKEN) {
    return `Bearer ${env.TWITTER_USER_ACCESS_TOKEN}`;
  }
  return buildOAuth1Header({
    method,
    url,
    consumerKey: env.TWITTER_API_KEY!,
    consumerSecret: env.TWITTER_API_SECRET!,
    token: env.TWITTER_ACCESS_TOKEN!,
    tokenSecret: env.TWITTER_ACCESS_TOKEN_SECRET!,
  });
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
  const characters = [...text];
  return characters.length <= env.X_PREMIUM_POST_MAX_CHARACTERS
    ? text
    : `${characters.slice(0, env.X_PREMIUM_POST_MAX_CHARACTERS - 1).join("").trim()}…`;
}

export async function postToX(text: string): Promise<XPublishResult> {
  const payload = text.trim();
  if (!payload) {
    throw new XPublishError("X post content is empty");
  }

  try {
    return await xOAuthService().publish(payload);
  } catch (error) {
    if (error instanceof XPublishError) throw error;
    if (error instanceof XOAuthError && error.code !== "x_oauth_not_connected") {
      throw new XPublishError(error.message, error.outcome);
    }
    if (!(error instanceof XOAuthError)) {
      throw new XPublishError("X OAuth2 publishing preflight failed", "failed");
    }
  }

  requireCredentials();

  try {
    const createRequest = buildXApiV2Request({ operation: "create_post", text: payload });
    const authHeader = buildXAuthorizationHeader("POST", createRequest.url);

    const createResponse = await axios.post(
      createRequest.url,
      createRequest.body,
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

    const verifyRequest = buildXApiV2Request({ operation: "get_post", postId: tweetId });
    const verifyResponse = await axios.get(verifyRequest.url, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: { Authorization: buildXAuthorizationHeader("GET", verifyRequest.url) },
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
