import crypto from "node:crypto";
import { redactAssetSecrets } from "./config.js";
import { classifyAssetLicence, evaluateCandidateEligibility } from "./licences.js";
import type { AssetSourceAdapter, ThematicAssetObjectStore } from "./ports.js";
import type {
  RejectedThematicAsset,
  SafeAssetLogEvent,
  StoredThematicAsset,
  ThematicAssetManifest,
  ThematicAssetsConfig,
} from "./types.js";

export interface ThematicAssetServiceDeps {
  config: ThematicAssetsConfig;
  store: ThematicAssetObjectStore;
  adapters: AssetSourceAdapter[];
  nowIso?: () => string;
  log?: (event: SafeAssetLogEvent) => void;
}

export interface IngestThemeInput {
  theme: string;
  query?: string;
  limit?: number;
}

export interface IngestThemeResult {
  theme: string;
  stored: StoredThematicAsset[];
  rejected: RejectedThematicAsset[];
  manifest: ThematicAssetManifest;
}

function sanitizeSlug(raw: string): string {
  const cleaned = String(raw || "asset")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "asset";
}

function extensionFromContentType(contentType: string): string {
  const mime = String(contentType || "").toLowerCase();
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("mp4")) return "mp4";
  if (mime.includes("webm")) return "webm";
  return "jpg";
}

export class ThematicAssetService {
  private readonly config: ThematicAssetsConfig;
  private readonly store: ThematicAssetObjectStore;
  private readonly adapters: AssetSourceAdapter[];
  private readonly nowIso: () => string;
  private readonly log: (event: SafeAssetLogEvent) => void;

  constructor(deps: ThematicAssetServiceDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.adapters = deps.adapters;
    this.nowIso = deps.nowIso ?? (() => new Date().toISOString());
    this.log = deps.log ?? (() => {});
  }

  private secretValues(): string[] {
    return [
      this.config.s3AccessKey,
      this.config.s3SecretKey,
      this.config.pexelsApiKey,
      this.config.pixabayApiKey,
      this.config.unsplashAccessKey,
    ];
  }

  async ingestTheme(input: IngestThemeInput): Promise<IngestThemeResult> {
    const cleanTheme = sanitizeSlug(input.theme);
    const searchQuery = String(input.query ?? input.theme).trim() || cleanTheme;
    const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 10)));

    const stored: StoredThematicAsset[] = [];
    const rejected: RejectedThematicAsset[] = [];
    const existingManifest = (await this.store.getManifest()) ?? {
      schemaVersion: 1 as const,
      bucket: this.config.s3Bucket,
      updatedAtIso: this.nowIso(),
      assets: [],
    };
    const byId = new Map<string, StoredThematicAsset>(
      existingManifest.assets.map((entry) => [`${entry.source}:${entry.id}`, entry]),
    );

    for (const adapter of this.adapters) {
      const candidates = await adapter.search(searchQuery, limit);
      for (const candidate of candidates) {
        if (stored.length >= limit) break;
        const verdict = evaluateCandidateEligibility(candidate, this.config.titleBlocklist);
        if (!verdict.ok) {
          rejected.push({
            id: candidate.id,
            source: candidate.source,
            title: candidate.title,
            licence: candidate.licence,
            reason: verdict.reason,
          });
          this.log({
            event: "thematic_asset_rejected",
            theme: cleanTheme,
            candidateId: candidate.id,
            reason: verdict.reason,
          });
          continue;
        }

        const licenceCode = classifyAssetLicence(candidate.licence) ?? verdict.licenceCode;
        const ext = extensionFromContentType(candidate.contentType);
        const objectKey = `themes/${cleanTheme}/${sanitizeSlug(candidate.source)}-${sanitizeSlug(candidate.id)}.${ext}`;

        try {
          const body = await adapter.download(candidate);
          const sha256 = crypto.createHash("sha256").update(body).digest("hex");
          const putResult = await this.store.putAssetObject({
            key: objectKey,
            body,
            contentType: candidate.contentType || "application/octet-stream",
            metadata: {
              theme: cleanTheme,
              source: candidate.source,
              licence: candidate.licence,
              licence_code: licenceCode,
              licence_url: candidate.licenceUrl,
              author: candidate.author,
              source_url: candidate.sourceUrl,
              attribution: candidate.attribution,
              sha256,
            },
          });

          const record: StoredThematicAsset = {
            id: candidate.id,
            theme: cleanTheme,
            source: candidate.source,
            mediaType: candidate.mediaType,
            title: candidate.title,
            objectKey: putResult.key,
            etag: putResult.etag,
            versionId: putResult.versionId,
            sha256,
            bytes: body.byteLength,
            contentType: candidate.contentType,
            licence: candidate.licence,
            licenceCode,
            licenceUrl: candidate.licenceUrl,
            author: candidate.author,
            sourceUrl: candidate.sourceUrl,
            attribution: candidate.attribution,
            storedAtIso: this.nowIso(),
          };
          stored.push(record);
          byId.set(`${record.source}:${record.id}`, record);
          this.log({
            event: "thematic_asset_stored",
            theme: cleanTheme,
            candidateId: candidate.id,
            objectKey: putResult.key,
          });
        } catch (err) {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const safeDetail = redactAssetSecrets(rawMessage, this.secretValues());
          rejected.push({
            id: candidate.id,
            source: candidate.source,
            title: candidate.title,
            licence: candidate.licence,
            reason: "store_or_download_failed",
          });
          this.log({
            event: "thematic_asset_store_error",
            theme: cleanTheme,
            candidateId: candidate.id,
            reason: "store_or_download_failed",
            detail: safeDetail,
          });
        }
      }
    }

    const manifest: ThematicAssetManifest = {
      schemaVersion: 1,
      bucket: this.config.s3Bucket,
      updatedAtIso: this.nowIso(),
      assets: [...byId.values()],
    };
    await this.store.putManifest(manifest);

    return {
      theme: cleanTheme,
      stored,
      rejected,
      manifest,
    };
  }
}
