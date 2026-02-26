import { randomBytes } from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
} from "@prisma/client";
import { prisma } from "../db/client.js";
import { buildPasswordHash } from "../services/internalAuth.js";
import { listTrendPacks } from "../services/taxonomy.js";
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

type DummySource = {
  id: number;
  name: string;
  sourceType: SourceType;
};

const TOPIC_SEQUENCE: Topic[] = [
  Topic.AV,
  Topic.VEHICLE_SOFTWARE,
  Topic.BMS,
  Topic.BATTERY,
  Topic.SDV,
  Topic.EV,
  Topic.OTHER,
];

function parseBooleanArg(value: string, fallback: boolean): boolean {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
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
    if (token.startsWith("--articles=")) {
      const parsed = Number(token.slice("--articles=".length));
      if (Number.isFinite(parsed) && parsed > 0) {
        options.articleCount = Math.min(500, Math.floor(parsed));
      }
      continue;
    }
    if (token.startsWith("--clean=")) {
      options.cleanExisting = parseBooleanArg(token.slice("--clean=".length), options.cleanExisting);
      continue;
    }
    if (token.startsWith("--with-pipeline-run=")) {
      options.includePipelineRun = parseBooleanArg(
        token.slice("--with-pipeline-run=".length),
        options.includePipelineRun,
      );
      continue;
    }
    if (token.startsWith("--admin-username=")) {
      const value = token.slice("--admin-username=".length).trim();
      if (value) options.adminUsername = value;
      continue;
    }
    if (token.startsWith("--admin-password=")) {
      options.adminPassword = token.slice("--admin-password=".length);
      continue;
    }
    if (token.startsWith("--admin-password-env-key=")) {
      const value = token.slice("--admin-password-env-key=".length).trim();
      if (value) options.adminPasswordEnvKey = value;
      continue;
    }
    if (token.startsWith("--write-env-file=")) {
      const requested = parseBooleanArg(token.slice("--write-env-file=".length), false);
      if (requested) {
        throw new Error(
          "Guardrail violation: --write-env-file=true is disabled. Persist secrets through runtime secret storage only.",
        );
      }
      continue;
    }
  }

  return options;
}

function collectTrendPackIds(): string[] {
  const groups = listTrendPacks();
  const ids = groups.flatMap((group) => group.packs.map((pack) => String(pack.id || "").trim()).filter(Boolean));
  return ids.length ? ids : ["general_it_ot_convergence"];
}

function assertRuntimeSecretGuardrail() {
  const masterKey = String(process.env.RUNTIME_SECRETS_MASTER_KEY || "").trim();
  if (!masterKey) {
    throw new Error(
      "RUNTIME_SECRETS_MASTER_KEY is required. Configure it via shell/secret manager before running init:dummy-admin.",
    );
  }
}

async function upsertDummySources(trendPackIds: string[]): Promise<DummySource[]> {
  const defaultTermPacks = trendPackIds.slice(0, Math.min(4, trendPackIds.length));
  const definitions: Array<{
    sourceType: SourceType;
    name: string;
    priority: number;
    tags: string[];
    config: Record<string, unknown>;
  }> = [
    {
      sourceType: SourceType.rss,
      name: "DUMMY RSS Source",
      priority: 5,
      tags: ["dummy", "rss", "seed"],
      config: {
        url: "https://example.com/dummy/rss.xml",
        includeKeywords: ["autonomy", "battery", "agentic"],
        termPacks: defaultTermPacks,
        minSignalScore: 1,
      },
    },
    {
      sourceType: SourceType.scrape,
      name: "DUMMY Scrape Source",
      priority: 10,
      tags: ["dummy", "scrape", "seed"],
      config: {
        listUrls: ["https://example.com/dummy/news"],
        articleLinkSelector: "a[href]",
        allowPatterns: ["/dummy/"],
        includeKeywords: ["dpop", "pkce", "security"],
        termPacks: defaultTermPacks,
        minSignalScore: 1,
      },
    },
    {
      sourceType: SourceType.x,
      name: "DUMMY X Source",
      priority: 20,
      tags: ["dummy", "x", "seed"],
      config: {
        handle: "dummy_ev_news",
        limit: 15,
        includeKeywords: ["tesla", "nvidia", "openai"],
        termPacks: defaultTermPacks,
        minSignalScore: 1,
      },
    },
  ];

  const output: DummySource[] = [];
  for (const definition of definitions) {
    const record = await prisma.source.upsert({
      where: { name: definition.name },
      update: {
        sourceType: definition.sourceType,
        enabled: true,
        priority: definition.priority,
        pollingMinutes: 60,
        tagsJson: JSON.stringify(definition.tags),
        configJson: JSON.stringify(definition.config),
      },
      create: {
        sourceType: definition.sourceType,
        name: definition.name,
        enabled: true,
        priority: definition.priority,
        pollingMinutes: 60,
        tagsJson: JSON.stringify(definition.tags),
        configJson: JSON.stringify(definition.config),
      },
      select: { id: true, name: true, sourceType: true },
    });

    output.push({
      id: record.id,
      name: record.name,
      sourceType: record.sourceType,
    });
  }

  return output;
}

async function cleanupExistingDummyData(sourceIds: number[]) {
  if (!sourceIds.length) return;

  await prisma.pipelineRun.deleteMany({
    where: {
      id: { startsWith: "dummy_init_" },
    },
  });

  await prisma.article.deleteMany({
    where: {
      sourceId: { in: sourceIds },
    },
  });

  await prisma.rawItem.deleteMany({
    where: {
      sourceId: { in: sourceIds },
    },
  });
}

function buildDummyUrl(index: number): string {
  if (index > 0 && index % 9 === 0) {
    return `https://example.com/dummy/shared/security-brief-${index % 4}?utm_source=dummy`;
  }
  return `https://example.com/dummy/news/2026/${index % 12}/story-${index}?utm_source=dummy&utm_medium=seed`;
}

async function seedDummyArticles(args: {
  sources: DummySource[];
  articleCount: number;
  trendPackIds: string[];
  runId: string;
}) {
  const { sources, articleCount, trendPackIds, runId } = args;
  let duplicateCount = 0;
  let selectedCount = 0;

  for (let index = 0; index < articleCount; index += 1) {
    const source = sources[index % sources.length];
    const topic = TOPIC_SEQUENCE[index % TOPIC_SEQUENCE.length];
    const url = buildDummyUrl(index);
    const normalized = normalizeUrl(url);
    const trendPack = index % 2 === 0 ? trendPackIds[index % trendPackIds.length] : null;
    const is2026Trend = Boolean(trendPack);
    const jargonScore = is2026Trend ? Number((3.2 + (index % 7) * 0.55).toFixed(2)) : Number((0.6 + (index % 3) * 0.25).toFixed(2));
    const signalScore = Number((jargonScore + (is2026Trend ? 1.2 : 0.1)).toFixed(2));
    const status = index % 11 === 0 ? ArticleStatus.duplicate : ArticleStatus.new;
    const publishedAt = new Date(Date.now() - index * 45 * 60 * 1000);

    if (status === ArticleStatus.duplicate) {
      duplicateCount += 1;
    } else {
      selectedCount += 1;
    }

    const rawItem = await prisma.rawItem.create({
      data: {
        sourceId: source.id,
        runId,
        externalId: `${runId}_${index}`,
        title: `[DUMMY] ${topic} development update ${index}`,
        url,
        normalizedUrl: normalized,
        publishedAt,
        author: "Dummy Seed Bot",
        summary: `Dummy summary ${index} for ${topic}.`,
        rawPayload: JSON.stringify({
          seed: true,
          index,
          source: source.name,
          topic,
          trendPack,
        }),
      },
      select: { id: true },
    });

    await prisma.article.create({
      data: {
        sourceId: source.id,
        rawItemId: rawItem.id,
        title: `[DUMMY] ${topic} update ${index}`,
        url,
        normalizedUrl: normalized,
        canonicalDomain: canonicalDomain(normalized),
        publishedAt,
        author: "Dummy Seed Bot",
        summary: `Seeded dummy article ${index} for initialization and workflow tests.`,
        fullText: `Dummy full text ${index} covering ${topic}. This record is generated for local initialization tests.`,
        language: "en",
        topic,
        status,
        signalsJson: JSON.stringify({
          signalScore,
          jargonScore,
          trendPack,
          is2026Trend,
          sourceSeed: true,
        }),
        jargonScore,
        trendPack,
        is2026Trend,
        extractedFactsJson: JSON.stringify({
          seeded: true,
          testCase: "dummy_init",
          index,
          topic,
        }),
      },
    });
  }

  return {
    createdCount: articleCount,
    duplicateCount,
    selectedCount,
  };
}

async function seedDummyPipelineRun(args: {
  runId: string;
  articleCount: number;
  duplicateCount: number;
  selectedCount: number;
  sourceIds: number[];
}) {
  const { runId, articleCount, duplicateCount, selectedCount, sourceIds } = args;

  await prisma.pipelineRun.create({
    data: {
      id: runId,
      trigger: RunTrigger.manual,
      status: RunStatus.success,
      startedAt: new Date(Date.now() - 20_000),
      finishedAt: new Date(),
      durationMs: 20_000,
      itemsIngested: articleCount,
      itemsNormalized: articleCount,
      duplicatesCount: duplicateCount,
      errorsCount: 0,
      selectedCount,
      summaryJson: JSON.stringify({
        seeded: true,
        note: "Dummy initialization run",
      }),
    },
  });

  await prisma.pipelineLog.createMany({
    data: [
      {
        runId,
        level: "info",
        step: "ingestion",
        sourceId: sourceIds[0] || null,
        message: "Dummy initialization ingestion completed.",
        payloadJson: JSON.stringify({ articleCount }),
        durationMs: 5000,
      },
      {
        runId,
        level: "info",
        step: "dedup",
        sourceId: null,
        message: "Dummy initialization dedup completed.",
        payloadJson: JSON.stringify({ duplicateCount }),
        durationMs: 4000,
      },
      {
        runId,
        level: "info",
        step: "post_generation",
        sourceId: null,
        message: "Dummy initialization ranking/post generation simulated.",
        payloadJson: JSON.stringify({ selectedCount }),
        durationMs: 3000,
      },
    ],
  });
}

function buildAdminBootstrap(options: Options) {
  const envPassword = String(process.env[options.adminPasswordEnvKey] || "");
  const password = options.adminPassword || envPassword;
  if (!password.trim()) {
    throw new Error(
      `Missing admin password. Provide --admin-password=... or set ${options.adminPasswordEnvKey} in process environment.`,
    );
  }
  const passwordHash = buildPasswordHash(password);
  const jwtSecret = randomBytes(48).toString("base64url");

  return {
    username: options.adminUsername,
    passwordHash,
    jwtSecret,
    passwordFrom: options.adminPassword ? "cli-argument" : `process-env:${options.adminPasswordEnvKey}`,
  };
}

async function persistAdminBootstrap(admin: ReturnType<typeof buildAdminBootstrap>) {
  updateConfig("INTERNAL_AUTH_USERNAME", admin.username);
  updateConfig("SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH", "true");
  updateConfig("INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK", "true");
  await setSecret("INTERNAL_AUTH_PASSWORD_HASH", admin.passwordHash);
  await setSecret("INTERNAL_AUTH_JWT_SECRET", admin.jwtSecret);
  const secrets = await listSecrets();
  return secrets.filter((item) =>
    ["INTERNAL_AUTH_PASSWORD_HASH", "INTERNAL_AUTH_JWT_SECRET"].includes(item.key),
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  assertRuntimeSecretGuardrail();
  const trendPackIds = collectTrendPackIds();
  const runId = `dummy_init_${Date.now()}`;

  await prisma.$connect();

  const sources = await upsertDummySources(trendPackIds);
  if (options.cleanExisting) {
    await cleanupExistingDummyData(sources.map((item) => item.id));
  }

  const seeded = await seedDummyArticles({
    sources,
    articleCount: options.articleCount,
    trendPackIds,
    runId,
  });

  if (options.includePipelineRun) {
    await seedDummyPipelineRun({
      runId,
      articleCount: seeded.createdCount,
      duplicateCount: seeded.duplicateCount,
      selectedCount: seeded.selectedCount,
      sourceIds: sources.map((item) => item.id),
    });
  }

  const admin = buildAdminBootstrap(options);
  const configuredSecrets = await persistAdminBootstrap(admin);

  const response = {
    ok: true,
    seeded: {
      runId,
      sourceCount: sources.length,
      articleCount: seeded.createdCount,
      duplicateCount: seeded.duplicateCount,
      selectedCount: seeded.selectedCount,
      includePipelineRun: options.includePipelineRun,
      cleanExisting: options.cleanExisting,
      sources,
    },
    adminBootstrap: {
      username: admin.username,
      passwordFrom: admin.passwordFrom,
      configuredSecrets,
      note: "Secrets were persisted to encrypted RuntimeSecret storage and not written to local files or logs.",
    },
    usage: {
      command: "npm run init:dummy-admin",
      examples: [
        "INIT_ADMIN_PASSWORD='ChangeMe!123' npm run init:dummy-admin -- --articles=60 --admin-username=internal-admin",
        "npm run init:dummy-admin -- --admin-password='ChangeMe!123' --admin-username=internal-admin",
      ],
    },
  };

  process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
  await prisma.$disconnect();
}

const entrypointArg = process.argv[1] || "";
if (entrypointArg.endsWith("initDummyDataAndAdmin.ts") || entrypointArg.endsWith("initDummyDataAndAdmin.js")) {
  main().catch(async (error) => {
    process.stderr.write(`init:dummy-admin failed: ${error instanceof Error ? error.message : String(error)}\n`);
    await prisma.$disconnect();
    process.exitCode = 1;
  });
}
