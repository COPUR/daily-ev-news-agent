import { randomBytes } from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
} from "../domain/persistence.js";
import { connectToDatabase, disconnectFromDatabase } from "../infrastructure/mongodb/connection.js";
import {
  ArticleModel,
  PipelineLogModel,
  PipelineRunModel,
  RawItemModel,
  SourceModel,
} from "../infrastructure/mongodb/models.js";
import { buildPasswordHash } from "../services/internalAuth.js";
import { listSecrets, setSecret, updateConfig } from "../services/runtimeAdmin.js";
import { canonicalDomain, normalizeUrl } from "../utils/url.js";

type Options = {
  articleCount: number;
  cleanExisting: boolean;
  includePipelineRun: boolean;
  adminUsername: string;
  adminPassword: string;
  adminPasswordEnvKey: string;
};

type DummySource = { id: string; name: string; sourceType: SourceType };

const TOPICS = Object.values(Topic);

function boolArg(raw: string, fallback: boolean): boolean {
  if (["1", "true", "yes", "on"].includes(raw.trim().toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(raw.trim().toLowerCase())) return false;
  return fallback;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    articleCount: 36,
    cleanExisting: true,
    includePipelineRun: true,
    adminUsername: "internal-admin",
    adminPassword: "",
    adminPasswordEnvKey: "INIT_ADMIN_PASSWORD",
  };
  for (const token of argv) {
    if (token.startsWith("--articles=")) options.articleCount = Math.max(1, Math.min(500, Number(token.split("=")[1]) || 36));
    else if (token.startsWith("--clean=")) options.cleanExisting = boolArg(token.split("=")[1], options.cleanExisting);
    else if (token.startsWith("--with-pipeline-run=")) options.includePipelineRun = boolArg(token.split("=")[1], options.includePipelineRun);
    else if (token.startsWith("--admin-username=")) options.adminUsername = token.split("=").slice(1).join("=").trim() || options.adminUsername;
    else if (token.startsWith("--admin-password=")) options.adminPassword = token.split("=").slice(1).join("=");
    else if (token.startsWith("--admin-password-env-key=")) options.adminPasswordEnvKey = token.split("=").slice(1).join("=").trim() || options.adminPasswordEnvKey;
    else if (token === "--write-env-file=true") throw new Error("Guardrail violation: writing secrets to an env file is disabled.");
  }
  return options;
}

async function upsertSources(): Promise<DummySource[]> {
  const definitions = [
    { sourceType: SourceType.rss, name: "DUMMY RSS Source", priority: 5, config: { url: "https://example.com/dummy/rss.xml" } },
    { sourceType: SourceType.scrape, name: "DUMMY Scrape Source", priority: 10, config: { listUrls: ["https://example.com/dummy/news"] } },
    { sourceType: SourceType.x, name: "DUMMY X Source", priority: 20, config: { handle: "dummy_ev_news" } },
  ];
  const result: DummySource[] = [];
  for (const definition of definitions) {
    const source = await SourceModel.findOneAndUpdate(
      { name: definition.name },
      { $set: { ...definition, enabled: true, pollingMinutes: 60, tags: ["dummy", "seed"], auth: null } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    ).lean();
    result.push({ id: String(source!._id), name: String(source!.name), sourceType: source!.sourceType as SourceType });
  }
  return result;
}

async function cleanSources(sourceIds: string[]) {
  const rawIds = await RawItemModel.distinct("_id", { sourceId: { $in: sourceIds } });
  await Promise.all([
    PipelineRunModel.deleteMany({ _id: /^dummy_init_/ }),
    PipelineLogModel.deleteMany({ runId: /^dummy_init_/ }),
    ArticleModel.deleteMany({ $or: [{ sourceId: { $in: sourceIds } }, { rawItemId: { $in: rawIds } }] }),
    RawItemModel.deleteMany({ sourceId: { $in: sourceIds } }),
  ]);
}

async function seedArticles(sources: DummySource[], articleCount: number, runId: string) {
  let duplicateCount = 0;
  for (let index = 0; index < articleCount; index += 1) {
    const source = sources[index % sources.length];
    const topic = TOPICS[index % TOPICS.length];
    const url = `https://example.com/dummy/news/2026/story-${index}?utm_source=dummy`;
    const normalizedUrl = normalizeUrl(url);
    const status = index % 11 === 0 ? ArticleStatus.duplicate : ArticleStatus.new;
    if (status === ArticleStatus.duplicate) duplicateCount += 1;
    const publishedAt = new Date(Date.now() - index * 45 * 60_000);
    const rawItem = await RawItemModel.create({
      sourceId: source.id,
      runId,
      externalId: `${runId}_${index}`,
      title: `[DUMMY] ${topic} update ${index}`,
      url,
      normalizedUrl,
      publishedAt,
      author: "Dummy Seed Bot",
      summary: `Dummy summary ${index}.`,
      rawPayload: { seed: true, index, source: source.name, topic },
    });
    await ArticleModel.create({
      sourceId: source.id,
      rawItemId: rawItem._id,
      ingestionRunId: runId,
      title: `[DUMMY] ${topic} update ${index}`,
      url,
      normalizedUrl,
      canonicalDomain: canonicalDomain(normalizedUrl),
      publishedAt,
      author: "Dummy Seed Bot",
      summary: `Seeded article ${index}.`,
      fullText: `Dummy full text ${index} covering ${topic}.`,
      language: "en",
      topic,
      status,
      tags: ["dummy", "seed"],
      signals: { sourceSeed: true },
      extractedFacts: { seeded: true, index, topic },
    });
  }
  return { createdCount: articleCount, duplicateCount, selectedCount: articleCount - duplicateCount };
}

async function seedRun(runId: string, counts: { createdCount: number; duplicateCount: number; selectedCount: number }, sourceIds: string[]) {
  await PipelineRunModel.create({
    _id: runId,
    trigger: RunTrigger.manual,
    status: RunStatus.success,
    startedAt: new Date(Date.now() - 20_000),
    finishedAt: new Date(),
    durationMs: 20_000,
    itemsIngested: counts.createdCount,
    itemsNormalized: counts.createdCount,
    duplicatesCount: counts.duplicateCount,
    selectedCount: counts.selectedCount,
    summary: { seeded: true },
  });
  await PipelineLogModel.insertMany([
    { runId, level: "info", step: "ingestion", sourceId: sourceIds[0] || null, message: "Dummy ingestion completed.", payload: { articleCount: counts.createdCount } },
    { runId, level: "info", step: "dedup", sourceId: null, message: "Dummy dedup completed.", payload: { duplicateCount: counts.duplicateCount } },
  ]);
}

async function bootstrapAdmin(options: Options) {
  const password = options.adminPassword || String(process.env[options.adminPasswordEnvKey] || "");
  if (!password.trim()) throw new Error(`Provide --admin-password or ${options.adminPasswordEnvKey}.`);
  updateConfig("INTERNAL_AUTH_USERNAME", options.adminUsername);
  updateConfig("SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH", "true");
  updateConfig("INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK", "true");
  await setSecret("INTERNAL_AUTH_PASSWORD_HASH", buildPasswordHash(password));
  await setSecret("INTERNAL_AUTH_JWT_SECRET", randomBytes(48).toString("base64url"));
  return (await listSecrets()).filter((item) => ["INTERNAL_AUTH_PASSWORD_HASH", "INTERNAL_AUTH_JWT_SECRET"].includes(item.key));
}

async function main() {
  if (!String(process.env.RUNTIME_SECRETS_MASTER_KEY || "").trim()) throw new Error("RUNTIME_SECRETS_MASTER_KEY is required.");
  const options = parseArgs(process.argv.slice(2));
  const runId = `dummy_init_${Date.now()}`;
  await connectToDatabase();
  const sources = await upsertSources();
  if (options.cleanExisting) await cleanSources(sources.map((source) => source.id));
  const seeded = await seedArticles(sources, options.articleCount, runId);
  if (options.includePipelineRun) await seedRun(runId, seeded, sources.map((source) => source.id));
  const configuredSecrets = await bootstrapAdmin(options);
  process.stdout.write(`${JSON.stringify({ ok: true, seeded: { runId, ...seeded, sources }, adminBootstrap: { username: options.adminUsername, configuredSecrets } }, null, 2)}\n`);
  await disconnectFromDatabase();
}

if (/initDummyDataAndAdmin\.(?:ts|js)$/.test(process.argv[1] || "")) {
  main().catch(async (error) => {
    process.stderr.write(`init:dummy-admin failed: ${error instanceof Error ? error.message : String(error)}\n`);
    await disconnectFromDatabase().catch(() => undefined);
    process.exitCode = 1;
  });
}
