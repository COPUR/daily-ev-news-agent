import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function testJwtSecret(): string {
  const left = createHash("sha256").update("internal-auth-api-tests-left").digest("hex");
  const right = createHash("sha256").update("internal-auth-api-tests-right").digest("hex");
  return `${left}${right}`;
}

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-internal-auth-"));
  const dbPath = path.join(tmpDir, "test.db");
  const newsletterPath = path.join(tmpDir, "newsletter_documents.json");
  const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
  fs.copyFileSync(fixtureDb, dbPath);
  fs.writeFileSync(newsletterPath, "[]\n", "utf-8");
  return { tmpDir, dbPath, newsletterPath };
}

let ctx: TestContext;
let prisma: any;
let app: any;

async function ensureInternalAuthTable() {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "InternalAuthToken" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "username" TEXT NOT NULL,
      "jti" TEXT NOT NULL,
      "tokenHash" TEXT NOT NULL,
      "tokenActive" BOOLEAN NOT NULL DEFAULT true,
      "issuedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME NOT NULL,
      "lastUsedAt" DATETIME,
      "revokedAt" DATETIME,
      "revokedReason" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    );
  `);
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "InternalAuthToken_jti_key"
    ON "InternalAuthToken" ("jti");
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "InternalAuthToken_username_tokenActive_idx"
    ON "InternalAuthToken" ("username", "tokenActive");
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "InternalAuthToken_expiresAt_idx"
    ON "InternalAuthToken" ("expiresAt");
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "RuntimeSecret" (
      "key" TEXT NOT NULL PRIMARY KEY,
      "encryptedValue" TEXT NOT NULL,
      "maskedPreview" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    );
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "RuntimeSecret_updatedAt_idx"
    ON "RuntimeSecret" ("updatedAt");
  `);
}

async function clearDb() {
  await prisma.internalAuthToken.deleteMany();
  await prisma.runtimeSecret.deleteMany();
}

beforeAll(async () => {
  ctx = createTempContext();
  process.env.DATABASE_URL = `file:${ctx.dbPath}`;
  process.env.NEWSLETTER_NOSQL_PATH = ctx.newsletterPath;
  process.env.LLM_PROVIDER = "none";
  process.env.INTERNAL_AUTH_USERNAME = "internal-admin";
  process.env.INTERNAL_AUTH_PASSWORD = "Passw0rd!123";
  delete process.env.INTERNAL_AUTH_PASSWORD_HASH;
  process.env.INTERNAL_AUTH_JWT_SECRET = testJwtSecret();
  process.env.INTERNAL_AUTH_TOKEN_TTL_SECONDS = "900";
  process.env.INTERNAL_AUTH_MAX_FAILED_ATTEMPTS = "3";
  process.env.INTERNAL_AUTH_LOCKOUT_SECONDS = "60";
  process.env.INTERNAL_AUTH_MIN_RESPONSE_MS = "1";
  process.env.INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS = "60";
  process.env.INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS = "20";
  process.env.INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS = "120";
  process.env.INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK = "true";
  process.env.INTERNAL_AUTH_ISSUER = "daily-ev-news-agent.test";
  process.env.INTERNAL_AUTH_AUDIENCE = "internal-api-test";
  process.env.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH = "true";
  process.env.RUNTIME_SECRETS_MASTER_KEY = "test-runtime-secrets-master-key-for-internal-auth-api";
  process.env.TWITTER_ACCESS_TOKEN_SECRET = "";

  vi.resetModules();
  prisma = (await import("../src/db/client.js")).prisma;
  await prisma.$connect();
  await ensureInternalAuthTable();
  await clearDb();

  const router = (await import("../src/routes/api.js")).createApiRouter();
  app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use(router);
}, 20_000);

beforeEach(async () => {
  await clearDb();
});

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("Internal JWT lifecycle API", () => {
  it("protects config/secrets routes when internal auth is required", async () => {
    const configRes = await request(app).get("/system/config");
    const secretsRes = await request(app).get("/system/secrets");
    const policyRes = await request(app).get("/auth/policy");

    expect(configRes.status).toBe(401);
    expect(configRes.body?.code).toBe("auth_required");
    expect(secretsRes.status).toBe(401);
    expect(secretsRes.body?.code).toBe("auth_required");
    expect(policyRes.status).toBe(401);
    expect(policyRes.body?.code).toBe("auth_required");
  });

  it("rejects authentication attempts from non-private client IPs", async () => {
    const res = await request(app)
      .post("/authenticate")
      .set("x-forwarded-for", "8.8.8.8")
      .send({ username: "internal-admin", password: "Passw0rd!123" });

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe("auth_forbidden_network");
  });

  it("authenticates, grants business/config access, then revokes token on logout", async () => {
    const authRes = await request(app)
      .post("/authenticate")
      .send({ username: "internal-admin", password: "Passw0rd!123" });

    expect(authRes.status).toBe(200);
    const token = String(authRes.body?.token || "");
    expect(token).toContain(".");

    const businessOk = await request(app).get("/business").set("Authorization", `Bearer ${token}`);
    expect(businessOk.status).toBe(200);
    expect(businessOk.body?.status).toBe("ok");

    const configOk = await request(app).get("/system/config").set("Authorization", `Bearer ${token}`);
    expect(configOk.status).toBe(200);
    expect(Array.isArray(configOk.body)).toBe(true);

    const policyOk = await request(app).get("/auth/policy").set("Authorization", `Bearer ${token}`);
    expect(policyOk.status).toBe(200);
    expect(policyOk.body?.tokenTtlSeconds).toBe(900);
    expect(policyOk.body?.singleActiveSessionPerUser).toBe(true);

    const tokenRow = await prisma.internalAuthToken.findFirst({
      where: { username: "internal-admin", tokenActive: true },
      orderBy: { id: "desc" },
    });
    expect(tokenRow).toBeTruthy();
    expect(tokenRow.jti).toBeTruthy();
    expect(tokenRow.tokenHash).toHaveLength(64);

    const logoutRes = await request(app).post("/logout").set("Authorization", `Bearer ${token}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body?.status).toBe("ok");

    const businessDenied = await request(app).get("/business").set("Authorization", `Bearer ${token}`);
    expect(businessDenied.status).toBe(401);
    expect(businessDenied.body?.code).toBe("token_inactive");
  });

  it("invalidates older tokens when a new token is minted", async () => {
    const auth1 = await request(app)
      .post("/authenticate")
      .send({ username: "internal-admin", password: "Passw0rd!123" });
    expect(auth1.status).toBe(200);
    const token1 = String(auth1.body?.token || "");

    const auth2 = await request(app)
      .post("/authenticate")
      .send({ username: "internal-admin", password: "Passw0rd!123" });
    expect(auth2.status).toBe(200);
    const token2 = String(auth2.body?.token || "");
    expect(token2).not.toBe(token1);

    const oldDenied = await request(app).get("/business").set("Authorization", `Bearer ${token1}`);
    expect(oldDenied.status).toBe(401);
    expect(oldDenied.body?.code).toBe("token_inactive");

    const newOk = await request(app).get("/business").set("Authorization", `Bearer ${token2}`);
    expect(newOk.status).toBe(200);

    const activeCount = await prisma.internalAuthToken.count({
      where: { username: "internal-admin", tokenActive: true },
    });
    expect(activeCount).toBe(1);
  });

  it("stores runtime secrets in DB with masked preview and encrypted payload", async () => {
    const authRes = await request(app)
      .post("/authenticate")
      .send({ username: "internal-admin", password: "Passw0rd!123" });
    expect(authRes.status).toBe(200);
    const token = String(authRes.body?.token || "");

    const setRes = await request(app)
      .put("/system/secrets/TWITTER_ACCESS_TOKEN_SECRET")
      .set("Authorization", `Bearer ${token}`)
      .send({ value: "super-secret-token-value-123456" });
    expect(setRes.status).toBe(200);
    expect(setRes.body?.configured).toBe(true);
    expect(setRes.body?.maskedPreview).toBe("sup***56");

    const row = await prisma.runtimeSecret.findUnique({
      where: { key: "TWITTER_ACCESS_TOKEN_SECRET" },
    });
    expect(row).toBeTruthy();
    expect(String(row.maskedPreview)).toBe("sup***56");
    expect(String(row.encryptedValue || "")).toContain(".");
    expect(String(row.encryptedValue || "")).not.toContain("super-secret-token-value-123456");

    const listRes = await request(app)
      .get("/system/secrets")
      .set("Authorization", `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    const listed = (Array.isArray(listRes.body) ? listRes.body : []).find(
      (item: any) => item.key === "TWITTER_ACCESS_TOKEN_SECRET",
    );
    expect(listed?.configured).toBe(true);
    expect(listed?.maskedPreview).toBe("sup***56");

    const clearRes = await request(app)
      .delete("/system/secrets/TWITTER_ACCESS_TOKEN_SECRET")
      .set("Authorization", `Bearer ${token}`);
    expect(clearRes.status).toBe(200);
    expect(clearRes.body?.configured).toBe(false);

    const deleted = await prisma.runtimeSecret.findUnique({
      where: { key: "TWITTER_ACCESS_TOKEN_SECRET" },
    });
    expect(deleted).toBeNull();
  });

  it("locks authentication after repeated failed attempts", async () => {
    for (let i = 0; i < 3; i += 1) {
      const res = await request(app)
        .post("/authenticate")
        .send({ username: "internal-admin", password: "invalid-password" });
      expect(res.status).toBe(401);
      expect(res.body?.code).toBe("auth_invalid_credentials");
    }

    const locked = await request(app)
      .post("/authenticate")
      .send({ username: "internal-admin", password: "Passw0rd!123" });
    expect(locked.status).toBe(429);
    expect(locked.body?.code).toBe("auth_locked");
  });
});
