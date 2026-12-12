import crypto from "node:crypto";
import {
  ThematicAssetConfigError,
  redactAssetSecrets,
  type PutAssetObjectInput,
  type PutAssetObjectResult,
  type ThematicAssetManifest,
  type ThematicAssetObjectStore,
} from "../../services/thematicAssets/index.js";

export interface S3ThematicAssetStoreOptions {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
  nowDate?: () => Date;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function encodeS3Path(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export class S3ThematicAssetStore implements ThematicAssetObjectStore {
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowDate: () => Date;

  constructor(options: S3ThematicAssetStoreOptions) {
    if (!options.endpoint || !options.accessKey || !options.secretKey) {
      throw new ThematicAssetConfigError("DEN_ASSETS_S3_ENDPOINT, access key, and secret key are required");
    }
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.bucket = options.bucket;
    this.region = options.region || "us-east-1";
    this.accessKey = options.accessKey;
    this.secretKey = options.secretKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowDate = options.nowDate ?? (() => new Date());
  }

  private signHeaders(
    method: string,
    canonicalUri: string,
    payload: Buffer,
    contentType: string,
    extraHeaders: Record<string, string>,
  ): Record<string, string> {
    const parsed = new URL(`${this.endpoint}${canonicalUri}`);
    const { amzDate, dateStamp } = formatAmzDate(this.nowDate());
    const payloadHash = sha256Hex(payload);

    const baseHeaders: Record<string, string> = {
      host: parsed.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...(contentType ? { "content-type": contentType } : {}),
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      const cleanVal = String(v ?? "").replace(/[\r\n]+/g, " ").trim();
      if (cleanVal) {
        baseHeaders[k.toLowerCase()] = cleanVal;
      }
    }

    const signedKeys = Object.keys(baseHeaders).sort();
    const canonicalHeaders = signedKeys.map((k) => `${k}:${baseHeaders[k]}\n`).join("");
    const signedHeaders = signedKeys.join(";");
    const canonicalRequest = [
      method.toUpperCase(),
      parsed.pathname,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    baseHeaders.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return baseHeaders;
  }

  private sanitizeError(detail: string): Error {
    return new Error(redactAssetSecrets(detail, [this.accessKey, this.secretKey]));
  }

  async putAssetObject(input: PutAssetObjectInput): Promise<PutAssetObjectResult> {
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/${encodeS3Path(input.key)}`;
    const metaHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.metadata)) {
      const cleanKey = k.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      metaHeaders[`x-amz-meta-${cleanKey}`] = v;
    }

    const headers = this.signHeaders("PUT", canonicalUri, input.body, input.contentType, metaHeaders);
    const res = await this.fetchImpl(`${this.endpoint}${canonicalUri}`, {
      method: "PUT",
      headers,
      body: new Uint8Array(input.body),
    });
    if (!res.ok) {
      throw this.sanitizeError(`S3 putAssetObject failed with HTTP ${res.status}`);
    }
    return {
      key: input.key,
      etag: res.headers.get("etag") ?? undefined,
      versionId: res.headers.get("x-amz-version-id") ?? undefined,
    };
  }

  async putManifest(manifest: ThematicAssetManifest): Promise<void> {
    const body = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/manifest.json`;
    const headers = this.signHeaders("PUT", canonicalUri, body, "application/json", {});
    const res = await this.fetchImpl(`${this.endpoint}${canonicalUri}`, {
      method: "PUT",
      headers,
      body: new Uint8Array(body),
    });
    if (!res.ok) {
      throw this.sanitizeError(`S3 putManifest failed with HTTP ${res.status}`);
    }
  }

  async getManifest(): Promise<ThematicAssetManifest | null> {
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/manifest.json`;
    const empty = Buffer.alloc(0);
    const headers = this.signHeaders("GET", canonicalUri, empty, "", {});
    const res = await this.fetchImpl(`${this.endpoint}${canonicalUri}`, {
      method: "GET",
      headers,
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw this.sanitizeError(`S3 getManifest failed with HTTP ${res.status}`);
    }
    return (await res.json()) as ThematicAssetManifest;
  }
}
