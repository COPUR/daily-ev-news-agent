import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { sanitizePrismaParamsForLog } from "../utils/dbLogRedaction.js";

function clampLogText(value: unknown, max = 2000): string {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const adapter = new PrismaBetterSqlite3(
  { url: env.DATABASE_URL },
  { timestampFormat: "unixepoch-ms" },
);

const prisma = new PrismaClient({
  adapter,
  log: env.VERBOSE_LOGS
    ? [
        { emit: "event", level: "query" },
        { emit: "event", level: "info" },
        { emit: "event", level: "warn" },
        { emit: "event", level: "error" },
      ]
    : [
        { emit: "event", level: "warn" },
        { emit: "event", level: "error" },
      ],
});

if (env.VERBOSE_LOGS) {
  prisma.$on("query", (event: Prisma.QueryEvent) => {
    const safeParams = sanitizePrismaParamsForLog(event.params);
    logger.debug(
      {
        target: event.target,
        durationMs: event.duration,
        query: clampLogText(event.query, 2400),
        params: clampLogText(safeParams, 2400),
      },
      "db_query",
    );
  });

  prisma.$on("info", (event: Prisma.LogEvent) => {
    logger.debug({ target: event.target, message: clampLogText(event.message, 1600) }, "db_info");
  });
}

prisma.$on("warn", (event: Prisma.LogEvent) => {
  logger.warn({ target: event.target, message: clampLogText(event.message, 1600) }, "db_warn");
});

prisma.$on("error", (event: Prisma.LogEvent) => {
  logger.error({ target: event.target, message: clampLogText(event.message, 1600) }, "db_error");
});

export { prisma };
