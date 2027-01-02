import { Router } from "express";
import mongoose from "mongoose";
import { SourceType, type SortOrder } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { PipelineLogModel, SourceModel } from "../infrastructure/mongodb/models.js";
import { fetchRss } from "../services/connectors/rss.js";
import { fetchScrape } from "../services/connectors/scrape.js";
import { fetchX } from "../services/connectors/x.js";
import { fetchGrok } from "../services/connectors/grok.js";
import { clusterCandidates } from "../services/dedup.js";
import {
  SignalCalibrationError,
  canonicalizeSourceConfigWithSignalCalibration,
  validateAndCalibrateSourceSignalConfig,
} from "../services/signalCalibration.js";
import { evaluate2026Signal, listTrendPacks } from "../services/taxonomy.js";
import { findSensitivePaths, redactSensitive } from "../utils/redact.js";
import { computeSimhash, localEmbedding } from "../utils/text.js";
import { normalizeUrl } from "../utils/url.js";
import { normalizeXHandle } from "../utils/x.js";
import { buildXApiV2Request } from "../services/xApiV2.js";
import { sendError } from "./http.js";
import { summarizeSourceHealthLogs, type SourceHealthLog } from "../services/newsSources/health.js";
import { platformAdminService } from "../services/platformAdmin/index.js";

function parseSortDir(value: unknown): SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function parseSource(source: any) {
  const authConfigured = Boolean(source.auth && typeof source.auth === "object" && Object.keys(source.auth).length);
  const config = source.config && typeof source.config === "object" ? source.config : {};
  return {
    ...source,
    id: String(source._id),
    _id: undefined,
    sourceType: source.sourceType,
    tags: Array.isArray(source.tags) ? source.tags : [],
    config: redactSensitive(config),
    // Never return auth payloads to the dashboard/API. Secrets belong in runtime secrets (.env) panel.
    auth: null,
    authConfigured,
  };
}

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePaths(value);
  if (hits.length > 0) {
    const preview = hits.slice(0, 5).join(", ");
    throw new Error(
      `${label} appears to contain secrets (paths: ${preview}${hits.length > 5 ? ", ..." : ""}). ` +
      "Do not store secrets in source config/auth. Use Config & Secrets (.env) instead.",
    );
  }
}

export interface SourcesRouterDeps {
  sourceModel?: Pick<typeof SourceModel, "find" | "countDocuments" | "findById" | "exists" | "create" | "findOneAndUpdate" | "deleteOne">;
  authorizeSourceMutation?: (request: any) => Promise<void>;
}

export function createSourcesRouter(deps?: SourcesRouterDeps) {
  const router = Router();
  const sourceModel = deps?.sourceModel ?? SourceModel;
  const authorizeSourceMutation =
    deps?.authorizeSourceMutation
    ?? ((request: Parameters<typeof router.use>[0] extends never ? never : any) =>
      platformAdminService().authorizeSecretAdminAccess(request));

  router.post("/x/api-request", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(buildXApiV2Request((request.body ?? {}) as any));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/sources", async (request, reply) => {
    const sourceType = request.query.sourceType ? String(request.query.sourceType) : "";

    const filter: Record<string, unknown> = {};
    if (sourceType) {
      filter.sourceType = sourceType as SourceType;
    }

    const rows = await SourceModel.find(filter).sort({ priority: 1, _id: 1 }).lean();
    reply.json(rows.map(parseSource));
  });

  router.get("/sources/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));

    const sourceType = request.query.sourceType ? String(request.query.sourceType).trim() : "";

    const filter: Record<string, unknown> = {};
    if (sourceType) {
      filter.sourceType = sourceType as SourceType;
    }

    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["priority", "id", "name", "sourceType", "enabled", "pollingMinutes", "lastFetchedAt"]),
      "priority",
    );
    const sortDir = parseSortDir(request.query.sortDir);

    const direction = sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = sortBy === "id" ? { _id: direction } : { [sortBy]: direction, _id: 1 };

    const [rows, total] = await Promise.all([
      SourceModel.find(filter).sort(sort).skip(offset).limit(limit).lean(),
      SourceModel.countDocuments(filter),
    ]);

    reply.json({
      items: rows.map(parseSource),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/sources/health", async (request, reply) => {
    const window = Math.max(5, Math.min(Number(request.query.window ?? 50), 500));
    const sinceHours = Math.max(1, Math.min(Number(request.query.sinceHours ?? 24), 720));
    const includeDisabled = String(request.query.includeDisabled ?? "").toLowerCase() === "true";
    const cutoff = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
    const sourceIdsRaw = request.query.sourceIds ? String(request.query.sourceIds).trim() : "";
    const sourceIds = sourceIdsRaw
      ? sourceIdsRaw
        .split(",")
        .map((item) => item.trim())
        .filter((id) => mongoose.isValidObjectId(id))
      : [];

    const filter: Record<string, unknown> = {};
    if (!includeDisabled) filter.enabled = true;
    if (sourceIds.length) {
      filter._id = { $in: sourceIds };
    }

    const sources = await SourceModel.find(filter).sort({ priority: 1, _id: 1 }).lean() as Array<Record<string, any>>;
    const sourceIdList = sources.map((source) => source._id);
    const logsBySource = await PipelineLogModel.aggregate<{ _id: unknown; logs: Array<Record<string, any>> }>([
      { $match: { sourceId: { $in: sourceIdList }, step: "ingestion", ts: { $gte: cutoff } } },
      { $sort: { sourceId: 1, ts: -1 } },
      { $group: { _id: "$sourceId", logs: { $push: { runId: "$runId", ts: "$ts", level: "$level", message: "$message", payload: "$payload" } } } },
      { $project: { logs: { $slice: ["$logs", window] } } },
    ]);
    const logMap = new Map(logsBySource.map((item) => [String(item._id), item.logs]));

    const output = [];
    for (const source of sources) {
      const logs = (logMap.get(String(source._id)) ?? []) as unknown as SourceHealthLog[];
      const health = summarizeSourceHealthLogs(logs);

      output.push({
        sourceId: String(source._id),
        sourceName: source.name,
        enabled: source.enabled,
        lastFetchedAt: source.lastFetchedAt,
        pollingMinutes: source.pollingMinutes,
        lastAttemptAt: source.lastAttemptAt ?? null,
        nextAttemptAt: source.nextAttemptAt ?? null,
        consecutiveFailures: source.consecutiveFailures ?? 0,
        lastAttemptOutcome: source.lastAttemptOutcome ?? null,
        ...health,
      });
    }

    reply.json(output);
  });

  router.get("/taxonomy/packs", (_request, reply) => {
    reply.json({ groups: listTrendPacks() });
  });

  router.post("/sources/test-scrape", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      const body = (request.body || {}) as Record<string, unknown>;
      const sourceId = String(body.sourceId ?? "");
      const existing = mongoose.isValidObjectId(sourceId)
        ? await sourceModel.findById(sourceId).lean() as Record<string, any> | null
        : null;

      const allowedSourceTypes = new Set(Object.values(SourceType));
      const sourceTypeRaw = String(body.sourceType ?? existing?.sourceType ?? SourceType.scrape).trim();
      if (!allowedSourceTypes.has(sourceTypeRaw as SourceType)) {
        return reply.status(400).json({ detail: `Unsupported sourceType: ${sourceTypeRaw}` });
      }
      const sourceType = sourceTypeRaw as SourceType;

      const sourceName = String(body.name ?? existing?.name ?? "Source Preview").trim() || "Source Preview";
      const baseConfig = existing?.config && typeof existing.config === "object" ? existing.config as Record<string, unknown> : {};
      if (
        body.config !== undefined
        && body.config !== null
        && (typeof body.config !== "object" || Array.isArray(body.config))
      ) {
        throw new SignalCalibrationError(
          "INVALID_SIGNAL_CONFIG",
          "Source signal configuration must be a non-null JSON object.",
        );
      }
      const patchConfig =
        body.config && typeof body.config === "object" && !Array.isArray(body.config)
          ? (body.config as Record<string, unknown>)
          : {};
      const config = { ...baseConfig, ...patchConfig };
      if (config) assertNoSecretsInJson(config, "config");
      const signalConfig = validateAndCalibrateSourceSignalConfig(config);

      const previewLimit = Math.max(1, Math.min(Number(body.limit ?? 25), 100));

      let connectorResult;
      if (sourceType === SourceType.rss) {
        connectorResult = await fetchRss(config, sourceName);
      } else if (sourceType === SourceType.scrape) {
        connectorResult = await fetchScrape(config, sourceName);
      } else if (sourceType === SourceType.x) {
        connectorResult = await fetchX(config, sourceName);
      } else if (sourceType === SourceType.grok) {
        connectorResult = await fetchGrok(config, sourceName);
      } else {
        connectorResult = { records: [], warnings: [], errors: [`Unsupported sourceType: ${sourceType}`] };
      }

      const enrichedItems = connectorResult.records.map((record) => {
        const signal = evaluate2026Signal(
          {
            title: record.title,
            summary: record.summary,
            url: record.url,
            payload: record.payload,
          },
          signalConfig,
        );
        return {
          externalId: record.externalId ?? null,
          title: record.title,
          url: record.url,
          publishedAt: record.publishedAt ?? null,
          summary: record.summary ?? null,
          signalScore: signal.signalScore,
          jargonScore: signal.jargonScore,
          trendPack: signal.trendPack,
          is2026Trend: signal.is2026Trend,
          accepted: signal.accepted,
          skipReason: signal.skipReason,
          signals: signal.signals,
        };
      });

      const acceptedCount = enrichedItems.filter((item) => item.accepted).length;
      const rejectedCount = enrichedItems.length - acceptedCount;

      reply.json({
        sourceId: existing?.id ?? null,
        sourceName,
        sourceType,
        fetchedCount: connectorResult.records.length,
        previewCount: Math.min(previewLimit, enrichedItems.length),
        acceptedCount,
        rejectedCount,
        signalConfig,
        warnings: connectorResult.warnings,
        errors: connectorResult.errors,
        items: enrichedItems.slice(0, previewLimit),
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/sources", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      const payload = request.body as any;
      const existing = await sourceModel.exists({ name: payload.name });
      if (existing) {
        return reply.status(409).json({ detail: "Source name already exists" });
      }

      const priority = Number.isFinite(Number(payload.priority)) ? Number(payload.priority) : 100;
      let canonicalConfig: Record<string, unknown> = {};
      if (payload.config !== undefined && payload.config !== null) {
        assertNoSecretsInJson(payload.config, "config");
        canonicalConfig = canonicalizeSourceConfigWithSignalCalibration(payload.config);
      }
      if (payload.auth) assertNoSecretsInJson(payload.auth, "auth");

      const created = await sourceModel.create({
          sourceType: payload.sourceType as SourceType,
          name: payload.name,
          enabled: Boolean(payload.enabled ?? true),
          priority,
          pollingMinutes: Number(payload.pollingMinutes ?? 1440),
          tags: payload.tags ?? [],
          config: canonicalConfig,
          auth: payload.auth ?? null,
      });
      reply.json(parseSource(created.toObject()));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/sources/:sourceId", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      const sourceId = String(request.params.sourceId);
      const source = mongoose.isValidObjectId(sourceId) ? await sourceModel.findById(sourceId).lean() as Record<string, any> | null : null;
      if (!source) {
        return reply.status(404).json({ detail: "Source not found" });
      }

      const payload = request.body as any;
      let canonicalConfig: Record<string, unknown> | undefined;
      if (payload.config !== undefined && payload.config !== null) {
        assertNoSecretsInJson(payload.config, "config");
        canonicalConfig = canonicalizeSourceConfigWithSignalCalibration(payload.config);
      }
      if (payload.auth) assertNoSecretsInJson(payload.auth, "auth");
      const priority =
        payload.priority !== undefined
          ? Number.isFinite(Number(payload.priority))
            ? Number(payload.priority)
            : source.priority
          : source.priority;
      const updated = await sourceModel.findOneAndUpdate({ _id: sourceId }, { $set: {
          sourceType: payload.sourceType ?? source.sourceType,
          name: payload.name ?? source.name,
          enabled: payload.enabled ?? source.enabled,
          priority,
          pollingMinutes: payload.pollingMinutes ?? source.pollingMinutes,
          tags: payload.tags ?? source.tags,
          config: canonicalConfig ?? source.config,
          auth: payload.auth !== undefined ? payload.auth : source.auth,
        } }, { returnDocument: "after" }).lean();
      if (!updated) return reply.status(404).json({ detail: "Source not found" });
      reply.json(parseSource(updated));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/x/preview", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 10), 100));
    const perUser = Math.max(1, Math.min(Number(request.query.perUser ?? 10), 100));

    const sources = await SourceModel.find({ enabled: true, sourceType: SourceType.x }).sort({ priority: 1, _id: 1 }).lean() as Array<Record<string, any>>;

    const warnings: string[] = [];
    const errors: string[] = [];

    const allItems: Array<{
      sourceId: string;
      sourceName: string;
      handle: string;
      externalId: string | null;
      url: string;
      title: string;
      summary: string;
      publishedAt: Date | null;
      payload: unknown;
    }> = [];

    for (const source of sources) {
      const config = source.config && typeof source.config === "object" ? source.config as Record<string, unknown> : {};
      const handle = normalizeXHandle(String(config.handle ?? ""));
      const configuredLimit = Number(config.limit ?? perUser);
      const userLimit = Number.isFinite(configuredLimit) ? Math.max(1, Math.min(configuredLimit, perUser)) : perUser;

      const result = await fetchX({ ...config, handle, limit: userLimit }, source.name);
      for (const warning of result.warnings) {
        warnings.push(`${source.name}: ${warning}`);
      }
      for (const error of result.errors) {
        errors.push(`${source.name}: ${error}`);
      }

      for (const record of result.records) {
        allItems.push({
          sourceId: String(source._id),
          sourceName: source.name,
          handle,
          externalId: record.externalId ?? null,
          url: record.url,
          title: record.title,
          summary: record.summary ?? "",
          publishedAt: record.publishedAt ?? null,
          payload: record.payload ?? null,
        });
      }
    }

    allItems.sort((a, b) => {
      const aTs = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
      const bTs = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
      return bTs - aTs;
    });

    const items = allItems.slice(0, limit);

    const candidates = items.map((item, index) => {
      const content = (item.summary || item.title || "").trim();
      return {
        id: String(index + 1),
        normalizedUrl: normalizeUrl(item.url),
        title: item.title || "",
        content,
        publishedAt: item.publishedAt,
        simhash: computeSimhash(content),
        embedding: localEmbedding(content),
      };
    });

    const clusters = clusterCandidates(candidates);
    const clusterOutput = clusters.map((cluster, idx) => ({
      clusterId: `C${idx + 1}`,
      primaryIndex: Number(cluster.primaryId) - 1,
      memberIndexes: cluster.members.map((member) => Number(member) - 1),
      reasons: [...new Set(cluster.reasons)],
    }));

    const itemCluster = new Array(items.length).fill(null).map(() => ({ clusterId: "", isPrimary: false }));
    for (const cluster of clusterOutput) {
      for (const memberIndex of cluster.memberIndexes) {
        itemCluster[memberIndex] = {
          clusterId: cluster.clusterId,
          isPrimary: memberIndex === cluster.primaryIndex,
        };
      }
    }

    let duplicatesCount = 0;
    for (const cluster of clusterOutput) {
      if (cluster.memberIndexes.length > 1) {
        duplicatesCount += cluster.memberIndexes.length - 1;
      }
    }

    reply.json({
      configured: { twitterBearerToken: Boolean(env.TWITTER_BEARER_TOKEN) },
      sources: sources.map((source) => {
        const config = source.config && typeof source.config === "object" ? source.config as Record<string, unknown> : {};
        return {
          id: String(source._id),
          name: source.name,
          enabled: source.enabled,
          priority: source.priority,
          handle: normalizeXHandle(String(config.handle ?? "")),
          limit: Number(config.limit ?? 10),
        };
      }),
      fetchedCount: allItems.length,
      returnedCount: items.length,
      warnings,
      errors,
      dedup: {
        clusters: clusterOutput,
        duplicatesCount,
        uniqueCount: clusterOutput.length,
      },
      items: items.map((item, index) => ({
        ...item,
        publishedAt: item.publishedAt ? new Date(item.publishedAt).toISOString() : null,
        dedup: itemCluster[index],
      })),
    });
  });

  router.post("/sources/:sourceId/toggle", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      const sourceId = String(request.params.sourceId);
      const source = mongoose.isValidObjectId(sourceId) ? await SourceModel.findById(sourceId).lean() : null;
      if (!source) {
        return reply.status(404).json({ detail: "Source not found" });
      }

      const enabled = ["true", "1", "yes"].includes(String(request.query.enabled ?? "").toLowerCase());
      const updated = await SourceModel.findOneAndUpdate({ _id: sourceId }, { $set: { enabled } }, { returnDocument: "after" }).lean();
      reply.json(parseSource(updated));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.delete("/sources/:sourceId", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      const sourceId = String(request.params.sourceId);
      const source = mongoose.isValidObjectId(sourceId) ? await SourceModel.findById(sourceId).lean() : null;
      if (!source) {
        return reply.status(404).json({ detail: "Source not found" });
      }

      await SourceModel.deleteOne({ _id: sourceId });
      reply.json({ deleted: true, sourceId });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
