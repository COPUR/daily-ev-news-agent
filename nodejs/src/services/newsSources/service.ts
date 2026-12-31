import { SourceType, type SortOrder } from "../../domain/persistence.js";
import { env } from "../../config/env.js";
import { findSensitivePathsEvidence, redactHttpResponseEvidence } from "../../infrastructure/http/responseRedaction.js";
import { computeSimhash, localEmbedding, normalizeUrl, normalizeXHandle } from "../../infrastructure/http/sourceFormattingAdapter.js";
import { fetchRss } from "../connectors/rss.js";
import { fetchScrape } from "../connectors/scrape.js";
import { fetchX } from "../connectors/x.js";
import { fetchGrok } from "../connectors/grok.js";
import { clusterCandidates } from "../dedup.js";
import { evaluate2026Signal, listTrendPacks, parseSourceSignalConfig } from "../taxonomy.js";
import { buildXApiV2Request } from "../xApiV2.js";
import { summarizeSourceHealthLogs, type SourceHealthLog } from "./health.js";
import type { NewsSourcesRepositoryPort } from "./ports.js";

export class NewsSourceApplicationError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "NewsSourceApplicationError";
  }
}

function parseSortDir(value: unknown): SortOrder {
  return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function parseSource(source: Record<string, any>) {
  const authConfigured = Boolean(source.auth && typeof source.auth === "object" && Object.keys(source.auth).length);
  const config = source.config && typeof source.config === "object" ? source.config : {};
  return {
    ...source,
    id: String(source._id ?? source.id ?? ""),
    _id: undefined,
    sourceType: source.sourceType,
    tags: Array.isArray(source.tags) ? source.tags : [],
    config: redactHttpResponseEvidence(config),
    // Never return auth payloads to the dashboard/API. Secrets belong in runtime secrets (.env) panel.
    auth: null,
    authConfigured,
  };
}

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePathsEvidence(value);
  if (hits.length > 0) {
    const preview = hits.slice(0, 5).join(", ");
    throw new NewsSourceApplicationError(
      400,
      `${label} appears to contain secrets (paths: ${preview}${hits.length > 5 ? ", ..." : ""}). ` +
      "Do not store secrets in source config/auth. Use Config & Secrets instead.",
      "source_secret_forbidden",
    );
  }
}

export class NewsSourcesApplicationService {
  constructor(private readonly repository: NewsSourcesRepositoryPort) {}

  buildXApiRequest(body: Record<string, unknown>) {
    return buildXApiV2Request(body as any);
  }

  listTaxonomyPacks() {
    return { groups: listTrendPacks() };
  }

  async listSources(sourceTypeRaw?: unknown) {
    const sourceType = sourceTypeRaw ? (String(sourceTypeRaw) as SourceType) : undefined;
    const rows = await this.repository.listSources(sourceType);
    return rows.map(parseSource);
  }

  async listSourcesPage(input: {
    limit?: unknown;
    offset?: unknown;
    sourceType?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 50), 500));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sourceTypeTrimmed = input.sourceType ? String(input.sourceType).trim() : "";
    const sourceType = sourceTypeTrimmed ? (sourceTypeTrimmed as SourceType) : undefined;
    const sortBy = parseSortBy(
      input.sortBy,
      new Set(["priority", "id", "name", "sourceType", "enabled", "pollingMinutes", "lastFetchedAt"]),
      "priority",
    );
    const sortDir = parseSortDir(input.sortDir);

    const { rows, total } = await this.repository.listSourcesPage({
      sourceType,
      limit,
      offset,
      sortBy,
      sortDir,
    });

    return {
      items: rows.map(parseSource),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    };
  }

  async getSourcesHealth(input: {
    window?: unknown;
    sinceHours?: unknown;
    includeDisabled?: unknown;
    sourceIds?: unknown;
  }) {
    const window = Math.max(5, Math.min(Number(input.window ?? 50), 500));
    const sinceHours = Math.max(1, Math.min(Number(input.sinceHours ?? 24), 720));
    const includeDisabled = String(input.includeDisabled ?? "").toLowerCase() === "true";
    const cutoff = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
    const sourceIdsRaw = input.sourceIds ? String(input.sourceIds).trim() : "";
    const sourceIds = sourceIdsRaw
      ? sourceIdsRaw.split(",").map((item) => item.trim()).filter(Boolean)
      : [];

    const { sources, logsBySourceId } = await this.repository.listSourcesWithIngestionLogs({
      includeDisabled,
      sourceIds,
      cutoff,
      window,
    });

    return sources.map((source) => {
      const logs = (logsBySourceId.get(String(source._id)) ?? []) as unknown as SourceHealthLog[];
      const health = summarizeSourceHealthLogs(logs);
      return {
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
      };
    });
  }

  async testScrape(body: Record<string, unknown>) {
    const sourceId = String(body.sourceId ?? "");
    const existing = sourceId ? await this.repository.findSourceById(sourceId) : null;

    const allowedSourceTypes = new Set(Object.values(SourceType));
    const sourceTypeRaw = String(body.sourceType ?? existing?.sourceType ?? SourceType.scrape).trim();
    if (!allowedSourceTypes.has(sourceTypeRaw as SourceType)) {
      throw new NewsSourceApplicationError(400, `Unsupported sourceType: ${sourceTypeRaw}`, "source_type_invalid");
    }
    const sourceType = sourceTypeRaw as SourceType;

    const sourceName = String(body.name ?? existing?.name ?? "Source Preview").trim() || "Source Preview";
    const baseConfig = existing?.config && typeof existing.config === "object"
      ? existing.config as Record<string, unknown>
      : {};
    const patchConfig = body.config && typeof body.config === "object" && !Array.isArray(body.config)
      ? body.config as Record<string, unknown>
      : {};
    const config = { ...baseConfig, ...patchConfig };
    assertNoSecretsInJson(config, "config");

    const previewLimit = Math.max(1, Math.min(Number(body.limit ?? 25), 100));

    let connectorResult;
    if (sourceType === SourceType.rss) {
      connectorResult = await fetchRss(config, sourceName);
    } else if (sourceType === SourceType.scrape) {
      connectorResult = await fetchScrape(config, sourceName);
    } else if (sourceType === SourceType.x) {
      connectorResult = await fetchX(config, sourceName);
    } else {
      connectorResult = await fetchGrok(config, sourceName);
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
        signals: signal.signals,
      };
    });

    const acceptedCount = enrichedItems.filter((item) => item.accepted).length;
    const rejectedCount = enrichedItems.length - acceptedCount;

    return {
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
    };
  }

  async createSource(payload: Record<string, any>) {
    const existing = await this.repository.existsByName(payload.name);
    if (existing) {
      throw new NewsSourceApplicationError(409, "Source name already exists", "source_name_conflict");
    }

    const priority = Number.isFinite(Number(payload.priority)) ? Number(payload.priority) : 100;
    if (payload.config) assertNoSecretsInJson(payload.config, "config");
    if (payload.auth) assertNoSecretsInJson(payload.auth, "auth");

    const created = await this.repository.createSource({
      sourceType: payload.sourceType as SourceType,
      name: payload.name,
      enabled: Boolean(payload.enabled ?? true),
      priority,
      pollingMinutes: Number(payload.pollingMinutes ?? 1440),
      tags: payload.tags ?? [],
      config: payload.config ?? {},
      auth: payload.auth ?? null,
    });
    return parseSource(created);
  }

  async updateSource(sourceId: string, payload: Record<string, any>) {
    const source = await this.repository.findSourceById(sourceId);
    if (!source) {
      throw new NewsSourceApplicationError(404, "Source not found", "source_not_found");
    }

    if (payload.config) assertNoSecretsInJson(payload.config, "config");
    if (payload.auth) assertNoSecretsInJson(payload.auth, "auth");
    const priority =
      payload.priority !== undefined
        ? Number.isFinite(Number(payload.priority))
          ? Number(payload.priority)
          : source.priority
        : source.priority;

    const updated = await this.repository.updateSource(sourceId, {
      sourceType: payload.sourceType ?? source.sourceType,
      name: payload.name ?? source.name,
      enabled: payload.enabled ?? source.enabled,
      priority,
      pollingMinutes: payload.pollingMinutes ?? source.pollingMinutes,
      tags: payload.tags ?? source.tags,
      config: payload.config ?? source.config,
      auth: payload.auth !== undefined ? payload.auth : source.auth,
    });
    if (!updated) {
      throw new NewsSourceApplicationError(404, "Source not found", "source_not_found");
    }
    return parseSource(updated);
  }

  async previewXSources(input: { limit?: unknown; perUser?: unknown }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 10), 100));
    const perUser = Math.max(1, Math.min(Number(input.perUser ?? 10), 100));

    const sources = await this.repository.listEnabledXSources();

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
      const config = source.config && typeof source.config === "object"
        ? source.config as Record<string, unknown>
        : {};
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

    return {
      configured: { twitterBearerToken: Boolean(env.TWITTER_BEARER_TOKEN) },
      sources: sources.map((source) => {
        const config = source.config && typeof source.config === "object"
          ? source.config as Record<string, unknown>
          : {};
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
    };
  }

  async toggleSource(sourceId: string, enabledRaw: unknown) {
    const source = await this.repository.findSourceById(sourceId);
    if (!source) {
      throw new NewsSourceApplicationError(404, "Source not found", "source_not_found");
    }
    const enabled = ["true", "1", "yes"].includes(String(enabledRaw ?? "").toLowerCase());
    const updated = await this.repository.toggleSourceEnabled(sourceId, enabled);
    if (!updated) {
      throw new NewsSourceApplicationError(404, "Source not found", "source_not_found");
    }
    return parseSource(updated);
  }

  async deleteSource(sourceId: string) {
    const source = await this.repository.findSourceById(sourceId);
    if (!source) {
      throw new NewsSourceApplicationError(404, "Source not found", "source_not_found");
    }
    await this.repository.deleteSource(sourceId);
    return { deleted: true, sourceId };
  }
}
