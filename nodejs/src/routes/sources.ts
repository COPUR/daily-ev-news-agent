import { Router } from "express";
import { SourceType, type Prisma } from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "../db/client.js";
import { fetchRss } from "../services/connectors/rss.js";
import { fetchScrape } from "../services/connectors/scrape.js";
import { fetchX } from "../services/connectors/x.js";
import { fetchGrok } from "../services/connectors/grok.js";
import { clusterCandidates } from "../services/dedup.js";
import { evaluate2026Signal, listTrendPacks, parseSourceSignalConfig } from "../services/taxonomy.js";
import { parseJson, stringifyJson } from "../utils/json.js";
import { findSensitivePaths, redactSensitive } from "../utils/redact.js";
import { computeSimhash, localEmbedding } from "../utils/text.js";
import { normalizeUrl } from "../utils/url.js";
import { normalizeXHandle } from "../utils/x.js";
import { sendError } from "./http.js";

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function parseSource(source: any) {
  const authRaw = String(source.authJson ?? "").trim();
  const authConfigured = Boolean(authRaw && authRaw !== "null" && authRaw !== "{}");
  const config = parseJson(source.configJson, {});
  return {
    ...source,
    sourceType: source.sourceType,
    tagsJson: parseJson(source.tagsJson, []),
    // If user mistakenly pastes secrets into configJson, never echo them back.
    configJson: redactSensitive(config),
    // Never return auth payloads to the dashboard/API. Secrets belong in runtime secrets (.env) panel.
    authJson: null,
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

export function createSourcesRouter() {
  const router = Router();
  router.get("/sources", async (request, reply) => {
    const sourceType = request.query.sourceType ? String(request.query.sourceType) : "";

    const where: Prisma.SourceWhereInput = {};
    if (sourceType) {
      where.sourceType = sourceType as SourceType;
    }

    const rows = await prisma.source.findMany({ where, orderBy: [{ priority: "asc" }, { id: "asc" }] });
    reply.json(rows.map(parseSource));
  });

  router.get("/sources/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));

    const sourceType = request.query.sourceType ? String(request.query.sourceType).trim() : "";

    const where: Prisma.SourceWhereInput = {};
    if (sourceType) {
      where.sourceType = sourceType as SourceType;
    }

    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["priority", "id", "name", "sourceType", "enabled", "pollingMinutes", "lastFetchedAt"]),
      "priority",
    );
    const sortDir = parseSortDir(request.query.sortDir);

    const orderBy: Prisma.SourceOrderByWithRelationInput[] = [];
    if (sortBy === "priority") {
      orderBy.push({ priority: sortDir }, { id: "asc" });
    } else if (sortBy === "lastFetchedAt") {
      orderBy.push({ lastFetchedAt: sortDir }, { id: "asc" });
    } else if (sortBy === "name") {
      orderBy.push({ name: sortDir }, { id: "asc" });
    } else if (sortBy === "sourceType") {
      orderBy.push({ sourceType: sortDir }, { id: "asc" });
    } else if (sortBy === "enabled") {
      orderBy.push({ enabled: sortDir }, { id: "asc" });
    } else if (sortBy === "pollingMinutes") {
      orderBy.push({ pollingMinutes: sortDir }, { id: "asc" });
    } else {
      orderBy.push({ id: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.source.findMany({ where, orderBy, take: limit, skip: offset }),
      prisma.source.count({ where }),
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
    const sourceIdsRaw = request.query.sourceIds ? String(request.query.sourceIds).trim() : "";
    const sourceIds = sourceIdsRaw
      ? sourceIdsRaw
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((id) => Number.isFinite(id) && id > 0)
      : [];

    const where: Prisma.SourceWhereInput = {};
    if (sourceIds.length) {
      where.id = { in: sourceIds };
    }

    const sources = await prisma.source.findMany({ where, orderBy: [{ priority: "asc" }, { id: "asc" }] });

    const output = [];
    for (const source of sources) {
      const logs = await prisma.pipelineLog.findMany({
        where: { sourceId: source.id, step: "ingestion" },
        orderBy: { ts: "desc" },
        take: window,
      });

      const successCount = logs.filter((item) => item.level === "info" && item.message.startsWith("Source ingested")).length;
      const skippedCount = logs.filter((item) => item.level === "info" && item.message.startsWith("Source skipped")).length;
      const warningCount = logs.filter((item) => item.level === "warning").length;
      const errors = logs.filter((item) => item.level === "error");
      const errorCount = errors.length;
      const signalAcceptedCount = logs.reduce((acc, item) => {
        const payload = parseJson<Record<string, unknown>>(item.payloadJson, {});
        return acc + Number(payload.signalAcceptedCount ?? 0);
      }, 0);
      const signalRejectedCount = logs.reduce((acc, item) => {
        const payload = parseJson<Record<string, unknown>>(item.payloadJson, {});
        return acc + Number(payload.signalRejectedCount ?? 0);
      }, 0);

      output.push({
        sourceId: source.id,
        sourceName: source.name,
        enabled: source.enabled,
        lastFetchedAt: source.lastFetchedAt,
        pollingMinutes: source.pollingMinutes,
        successCount,
        skippedCount,
        warningCount,
        errorCount,
        signalAcceptedCount,
        signalRejectedCount,
        successRate: successCount + errorCount > 0 ? Number((successCount / (successCount + errorCount)).toFixed(4)) : null,
        lastError: errors[0]?.message ?? null,
      });
    }

    reply.json(output);
  });

  router.get("/taxonomy/packs", (_request, reply) => {
    reply.json({ groups: listTrendPacks() });
  });

  router.post("/sources/test-scrape", async (request, reply) => {
    try {
      const body = (request.body || {}) as Record<string, unknown>;
      const sourceId = Number(body.sourceId ?? 0);
      const existing = Number.isFinite(sourceId) && sourceId > 0
        ? await prisma.source.findUnique({ where: { id: sourceId } })
        : null;

      const allowedSourceTypes = new Set(Object.values(SourceType));
      const sourceTypeRaw = String(body.sourceType ?? existing?.sourceType ?? SourceType.scrape).trim();
      if (!allowedSourceTypes.has(sourceTypeRaw as SourceType)) {
        return reply.status(400).json({ detail: `Unsupported sourceType: ${sourceTypeRaw}` });
      }
      const sourceType = sourceTypeRaw as SourceType;

      const sourceName = String(body.name ?? existing?.name ?? "Source Preview").trim() || "Source Preview";
      const baseConfig = existing ? parseJson<Record<string, unknown>>(existing.configJson, {}) : {};
      const patchConfig =
        body.configJson && typeof body.configJson === "object" && !Array.isArray(body.configJson)
          ? (body.configJson as Record<string, unknown>)
          : {};
      const config = { ...baseConfig, ...patchConfig };
      if (config) assertNoSecretsInJson(config, "configJson");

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

      const signalConfig = parseSourceSignalConfig(config);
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
          signalsJson: signal.signalsJson,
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
      const payload = request.body as any;
      const existing = await prisma.source.findUnique({ where: { name: payload.name } });
      if (existing) {
        return reply.status(409).json({ detail: "Source name already exists" });
      }

      const priority = Number.isFinite(Number(payload.priority)) ? Number(payload.priority) : 100;
      if (payload.configJson) assertNoSecretsInJson(payload.configJson, "configJson");
      if (payload.authJson) assertNoSecretsInJson(payload.authJson, "authJson");

      const created = await prisma.source.create({
        data: {
          sourceType: payload.sourceType as SourceType,
          name: payload.name,
          enabled: Boolean(payload.enabled ?? true),
          priority,
          pollingMinutes: Number(payload.pollingMinutes ?? 1440),
          tagsJson: stringifyJson(payload.tagsJson ?? []),
          configJson: stringifyJson(payload.configJson ?? {}),
          authJson: payload.authJson ? stringifyJson(payload.authJson) : null,
        },
      });
      reply.json(parseSource(created));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/sources/:sourceId", async (request, reply) => {
    try {
      const sourceId = Number(request.params.sourceId);
      const source = await prisma.source.findUnique({ where: { id: sourceId } });
      if (!source) {
        return reply.status(404).json({ detail: "Source not found" });
      }

      const payload = request.body as any;
      if (payload.configJson) assertNoSecretsInJson(payload.configJson, "configJson");
      if (payload.authJson) assertNoSecretsInJson(payload.authJson, "authJson");
      const priority =
        payload.priority !== undefined
          ? Number.isFinite(Number(payload.priority))
            ? Number(payload.priority)
            : source.priority
          : source.priority;
      const updated = await prisma.source.update({
        where: { id: sourceId },
        data: {
          sourceType: payload.sourceType ?? source.sourceType,
          name: payload.name ?? source.name,
          enabled: payload.enabled ?? source.enabled,
          priority,
          pollingMinutes: payload.pollingMinutes ?? source.pollingMinutes,
          tagsJson: payload.tagsJson ? stringifyJson(payload.tagsJson) : source.tagsJson,
          configJson: payload.configJson ? stringifyJson(payload.configJson) : source.configJson,
          authJson: payload.authJson !== undefined ? stringifyJson(payload.authJson) : source.authJson,
        },
      });
      reply.json(parseSource(updated));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/x/preview", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 10), 100));
    const perUser = Math.max(1, Math.min(Number(request.query.perUser ?? 10), 100));

    const sources = await prisma.source.findMany({
      where: { enabled: true, sourceType: SourceType.x },
      orderBy: [{ priority: "asc" }, { id: "asc" }],
    });

    const warnings: string[] = [];
    const errors: string[] = [];

    const allItems: Array<{
      sourceId: number;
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
      const config = parseJson<Record<string, unknown>>(source.configJson, {});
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
          sourceId: source.id,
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
        id: index + 1,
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
      primaryIndex: cluster.primaryId - 1,
      memberIndexes: cluster.members.map((member) => member - 1),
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
        const config = parseJson<Record<string, unknown>>(source.configJson, {});
        return {
          id: source.id,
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
    const sourceId = Number(request.params.sourceId);
    const source = await prisma.source.findUnique({ where: { id: sourceId } });
    if (!source) {
      return reply.status(404).json({ detail: "Source not found" });
    }

    const enabled = ["true", "1", "yes"].includes(String(request.query.enabled ?? "").toLowerCase());
    const updated = await prisma.source.update({ where: { id: sourceId }, data: { enabled } });
    reply.json(parseSource(updated));
  });

  router.delete("/sources/:sourceId", async (request, reply) => {
    const sourceId = Number(request.params.sourceId);
    const source = await prisma.source.findUnique({ where: { id: sourceId } });
    if (!source) {
      return reply.status(404).json({ detail: "Source not found" });
    }

    await prisma.source.delete({ where: { id: sourceId } });
    reply.json({ deleted: true, sourceId });
  });

  return router;
}
