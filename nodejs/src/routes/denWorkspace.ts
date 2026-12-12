import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request } from "express";
import { env } from "../config/env.js";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { createApiError, redactSensitive, sendError } from "./http.js";

const DEFAULT_STEPUP_FRESHNESS_SECONDS = 300;
const SAFE_MEDIA_ASSET_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{8,}|bearer\s+\S+|-----begin\s+[a-z\s]+key-----|oauth_token_secret\s*[:=]|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]+)/i;

export interface DenConfigSchemaState {
  version: string;
  min_sources: number;
  ollama_model: string;
  require_official_when_available: boolean;
  tr_grounding_enabled: boolean;
  forbidden_terms_count: number;
  voice_mode: "tts" | "silent";
  poll_hours: number;
  publisher_mode: "dry-run" | "live";
  note: string;
}

export interface DenWorkspaceStory {
  id: string;
  title: string;
  sourceCount: number;
  trGroundingStatus: string;
  anonymityClean: boolean;
  fiveW1H: {
    who: string;
    what: string;
    where: string;
    when: string;
    why: string;
    how: string;
  };
  turkeyContext: string;
  citations: Array<{ label: string; url: string }>;
  voiceScriptTr: string;
  voiceDurationSec: number;
  videoAssetId: string | null;
  metadataStripped: boolean;
}

export interface DenPreparedDraft {
  storyId: string;
  status: "pending_approval";
  contentHash: string;
  mainPostText: string;
  pollOptions: string[];
  replyText: string;
  sourceUrl: string;
  mode: "dry-run" | "live";
}

export interface DenPublishResult {
  status: "dry_run_completed" | "posted" | "uncertain" | "failed";
  mode: "dry-run" | "live";
  publishedId: string;
  contentHash: string;
}

export interface DenPublishedLedgerItem {
  id: string;
  publishedAt: string;
  title: string;
  state: string;
  mainText: string;
  replyUrl: string;
  pollSummary: string;
  ownPostMetrics: { impressions: number; likes: number; replies: number };
}

export interface DenWorkspaceDeps {
  authorizeAdmin?: (request: Request) => Promise<void>;
  authorizeOperator?: (request: Request) => Promise<void>;
  requireStepUp?: (request: Request, action: string) => Promise<boolean>;
  loadStories?: () => Promise<DenWorkspaceStory[]>;
  prepareDraft?: (storyId: string) => Promise<DenPreparedDraft>;
  approveAndPostDraft?: (input: { storyId: string; contentHash: string }) => Promise<DenPublishResult>;
  listPublished?: () => Promise<{
    spend: { testUsd: number; testCapUsd: number; totalUsd: number; totalCapUsd: number; breakerOpen: boolean };
    items: DenPublishedLedgerItem[];
  }>;
  mediaVideoDir?: string;
}

function resolveMediaVideoRoot(explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  const base = String(process.env.MEDIA_WORK_ROOT || path.resolve(process.cwd(), ".runtime/media-pipeline")).trim();
  return path.resolve(base, "videos");
}

function defaultStepUpFreshnessSeconds(): number {
  const configured = Number(process.env.VAULT_STEPUP_FRESHNESS_SECONDS || DEFAULT_STEPUP_FRESHNESS_SECONDS);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, DEFAULT_STEPUP_FRESHNESS_SECONDS)
    : DEFAULT_STEPUP_FRESHNESS_SECONDS;
}

async function defaultRequireStepUp(request: Request): Promise<boolean> {
  const ctx = await internalAuthBoundary().authorizeRequest(request);
  if (ctx.authenticationMethod !== "passkey") return false;
  const issuedEpochSec = Math.floor(Date.parse(ctx.issuedAt) / 1000);
  const ageSeconds = Math.floor(Date.now() / 1000) - issuedEpochSec;
  return Number.isFinite(ageSeconds) && ageSeconds >= 0 && ageSeconds <= defaultStepUpFreshnessSeconds();
}

export function createDenWorkspaceRouter(deps: DenWorkspaceDeps = {}) {
  const router = Router();
  const authorizeAdmin = deps.authorizeAdmin ?? ((request) => platformAdminService().authorizeSecretAdminAccess(request));
  const authorizeOperator = deps.authorizeOperator ?? ((request) => platformAdminService().authorizeOperatorAccess(request));
  const requireStepUp = deps.requireStepUp ?? ((request) => defaultRequireStepUp(request));
  const videoRoot = resolveMediaVideoRoot(deps.mediaVideoDir);

  const configState: DenConfigSchemaState = {
    version: "v1",
    min_sources: 2,
    ollama_model: String(env.LOCAL_LLM_MODEL || env.OLLAMA_MODEL || "qwen3.8:latest"),
    require_official_when_available: true,
    tr_grounding_enabled: true,
    forbidden_terms_count: 8,
    voice_mode: String(process.env.DEN_VIDEO_VOICE_MODE || "tts") === "silent" ? "silent" : "tts",
    poll_hours: 24,
    publisher_mode: env.PUBLISHER_MODE === "live" && env.PUBLISHER_LIVE_ENABLED ? "live" : "dry-run",
    note: "Sır dışı editoryal profil",
  };

  const ledgerItems: DenPublishedLedgerItem[] = [];

  router.get("/den/config/schema", async (request, reply) => {
    try {
      await authorizeAdmin(request);
      reply.setHeader("Cache-Control", "no-store");
      reply.json({ ...configState });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/den/config/schema", async (request, reply) => {
    try {
      await authorizeAdmin(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const serialized = JSON.stringify(body);
      if (SECRET_PATTERN.test(serialized)) {
        throw createApiError(400, "Secret-like values are rejected in non-secret config", "secret_rejected");
      }
      if (body.min_sources !== undefined) {
        const parsed = Number(body.min_sources);
        if (!Number.isFinite(parsed) || parsed < 2 || parsed > 10) {
          throw createApiError(400, "min_sources must be between 2 and 10", "invalid_min_sources");
        }
        configState.min_sources = Math.trunc(parsed);
      }
      if (body.poll_hours !== undefined) {
        const parsed = Number(body.poll_hours);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 168) {
          throw createApiError(400, "poll_hours must be between 1 and 168", "invalid_poll_hours");
        }
        configState.poll_hours = Math.trunc(parsed);
      }
      if (body.voice_mode !== undefined) {
        const mode = String(body.voice_mode).trim();
        if (mode !== "tts" && mode !== "silent") {
          throw createApiError(400, "voice_mode must be tts or silent", "invalid_voice_mode");
        }
        configState.voice_mode = mode;
      }
      if (typeof body.require_official_when_available === "boolean") {
        configState.require_official_when_available = body.require_official_when_available;
      }
      if (typeof body.tr_grounding_enabled === "boolean") {
        configState.tr_grounding_enabled = body.tr_grounding_enabled;
      }
      if (typeof body.note === "string") {
        configState.note = String(redactSensitive(body.note)).trim().slice(0, 240);
      }
      reply.setHeader("Cache-Control", "no-store");
      reply.json({ ...configState });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/den/pipeline/stories", async (request, reply) => {
    try {
      await authorizeOperator(request);
      const stories = deps.loadStories ? await deps.loadStories() : [];
      reply.setHeader("Cache-Control", "no-store");
      reply.json({
        stages: [
          { id: "ingest", status: "completed" },
          { id: "5n1k", status: stories.length ? "completed" : "pending" },
          { id: "script", status: stories.length ? "completed" : "pending" },
          { id: "tts", status: stories.some((s) => Boolean(s.voiceScriptTr)) ? "completed" : "pending" },
          { id: "video_qa", status: stories.some((s) => Boolean(s.videoAssetId)) ? "completed" : "pending" },
          { id: "hitl_queue", status: stories.length ? "ready" : "pending" },
        ],
        stories,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/media/video/:assetId", async (request, reply) => {
    try {
      await authorizeOperator(request);
      const assetId = String(request.params.assetId || "");
      if (!SAFE_MEDIA_ASSET_ID.test(assetId)) {
        throw createApiError(400, "Invalid media asset identifier", "invalid_media_asset_id");
      }
      const targetPath = path.resolve(videoRoot, `${assetId}.mp4`);
      if (!targetPath.startsWith(videoRoot + path.sep) || !fs.existsSync(targetPath)) {
        throw createApiError(404, "Media video asset not found", "media_asset_not_found");
      }
      reply.setHeader("Content-Type", "video/mp4");
      reply.setHeader("Cache-Control", "no-store");
      reply.sendFile(targetPath);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/den/x-publishing/prepare", async (request, reply) => {
    try {
      await authorizeOperator(request);
      const storyId = String((request.body ?? {})?.storyId || "").trim();
      if (!storyId) {
        throw createApiError(400, "storyId is required", "invalid_story_id");
      }
      if (deps.prepareDraft) {
        reply.setHeader("Cache-Control", "no-store");
        reply.json(await deps.prepareDraft(storyId));
        return;
      }
      const previewText = String((request.body ?? {})?.mainPostText || `DEN 5N1K özeti (${storyId})`).trim().slice(0, 260);
      const sourceUrl = String((request.body ?? {})?.sourceUrl || "").trim();
      const contentHash = createHash("sha256")
        .update(`${storyId}:${previewText}:${sourceUrl}`, "utf8")
        .digest("hex");
      reply.setHeader("Cache-Control", "no-store");
      reply.json({
        storyId,
        status: "pending_approval",
        contentHash,
        mainPostText: previewText,
        pollOptions: ["Önemli gelişme", "Regülasyon belirleyici", "Türkiye takvimi beklenmeli"],
        replyText: "Doğrulanmış birincil kaynak:",
        sourceUrl,
        mode: configState.publisher_mode,
      } satisfies DenPreparedDraft);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/den/x-publishing/approve-and-post-to-x", async (request, reply) => {
    try {
      await authorizeAdmin(request);
      const freshPasskey = await requireStepUp(request, "x_publish");
      if (!freshPasskey) {
        throw createApiError(403, "Fresh passkey step-up required to approve X publishing", "passkey_stepup_required");
      }
      const body = (request.body ?? {}) as { storyId?: unknown; contentHash?: unknown; mainPostText?: unknown; sourceUrl?: unknown };
      const storyId = String(body.storyId || "").trim();
      const contentHash = String(body.contentHash || "").trim();
      if (!storyId || !/^[a-f0-9]{64}$/i.test(contentHash)) {
        throw createApiError(400, "storyId and 64-char sha256 contentHash are required", "invalid_approval_payload");
      }
      const result: DenPublishResult = deps.approveAndPostDraft
        ? await deps.approveAndPostDraft({ storyId, contentHash })
        : {
            status: "dry_run_completed",
            mode: "dry-run",
            publishedId: `pub_dry_${Date.now()}`,
            contentHash,
          };
      if (!deps.listPublished) {
        ledgerItems.unshift({
          id: result.publishedId,
          publishedAt: new Date().toISOString(),
          title: storyId,
          state: result.status,
          mainText: String(redactSensitive(String(body.mainPostText || storyId))).slice(0, 260),
          replyUrl: String(body.sourceUrl || ""),
          pollSummary: "24 saatlik anket hazırlandı",
          ownPostMetrics: { impressions: 0, likes: 0, replies: 0 },
        });
      }
      reply.setHeader("Cache-Control", "no-store");
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/den/published", async (request, reply) => {
    try {
      await authorizeOperator(request);
      reply.setHeader("Cache-Control", "no-store");
      if (deps.listPublished) {
        reply.json(await deps.listPublished());
        return;
      }
      reply.json({
        spend: {
          testUsd: 0,
          testCapUsd: 0.5,
          totalUsd: 0,
          totalCapUsd: 2.8,
          breakerOpen: false,
        },
        items: ledgerItems,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
