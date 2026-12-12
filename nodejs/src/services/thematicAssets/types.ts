export type ReusableLicenceCode = "cc0" | "pd" | "cc-by" | "cc-by-sa";

export type AssetMediaType = "image" | "video";

export interface ThematicAssetCandidate {
  id: string;
  source: string;
  mediaType: AssetMediaType;
  title: string;
  sourceUrl: string;
  downloadUrl: string;
  licence: string;
  licenceUrl: string;
  author: string;
  attribution: string;
  contentType: string;
  width?: number;
  height?: number;
}

export interface StoredThematicAsset {
  id: string;
  theme: string;
  source: string;
  mediaType: AssetMediaType;
  title: string;
  objectKey: string;
  etag?: string;
  versionId?: string;
  sha256: string;
  bytes: number;
  contentType: string;
  licence: string;
  licenceCode: ReusableLicenceCode;
  licenceUrl: string;
  author: string;
  sourceUrl: string;
  attribution: string;
  storedAtIso: string;
}

export interface RejectedThematicAsset {
  id: string;
  source: string;
  title: string;
  licence: string;
  reason: string;
}

export interface ThematicAssetManifest {
  schemaVersion: 1;
  bucket: string;
  updatedAtIso: string;
  assets: StoredThematicAsset[];
}

export interface SafeThematicAssetsConfigSummary {
  s3EndpointConfigured: boolean;
  s3Bucket: string;
  s3Region: string;
  s3CredentialsConfigured: boolean;
  rateLimitMaxPerMin: number;
  rateLimitMinDelayMs: number;
  httpMaxRetries: number;
  titleBlocklist: string[];
  enabledStockProviders: string[];
}

export interface ThematicAssetsConfig {
  s3Endpoint: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKey: string;
  s3SecretKey: string;
  wikimediaApiUrl: string;
  userAgent: string;
  rateLimitMaxPerMin: number;
  rateLimitMinDelayMs: number;
  httpMaxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  titleBlocklist: string[];
  pexelsApiKey: string;
  pixabayApiKey: string;
  unsplashAccessKey: string;
  enabledStockProviders: string[];
  toSafeSummary: () => SafeThematicAssetsConfigSummary;
}

export interface SafeAssetLogEvent {
  event: string;
  theme?: string;
  candidateId?: string;
  objectKey?: string;
  reason?: string;
  detail?: string;
}
