import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
} from "jose";

const ORIGINAL_ENV = { ...process.env };

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-oauth-dpop-"));
  const dbPath = path.join(tmpDir, "test.db");
  const newsletterPath = path.join(tmpDir, "newsletter_documents.json");
  const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
  fs.copyFileSync(fixtureDb, dbPath);
  fs.writeFileSync(newsletterPath, "[]\n", "utf-8");
  return { tmpDir, dbPath, newsletterPath };
}

let ctx: TestContext | null = null;
let prisma: { $disconnect: () => Promise<void> } | null = null;

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  restoreEnv();
});

afterEach(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    prisma = null;
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    ctx = null;
  }
  restoreEnv();
});

async function buildProtectedApp() {
  ctx = createTempContext();

  const tokenSigningKeys = await generateKeyPair("RS256", { extractable: true });
  const dpopKeys = await generateKeyPair("ES256", { extractable: true });
  const tokenPublicJwk = await exportJWK(tokenSigningKeys.publicKey);
  const tokenPrivateKey = tokenSigningKeys.privateKey;
  const dpopPublicJwk = await exportJWK(dpopKeys.publicKey);
  const dpopPrivateKey = dpopKeys.privateKey;
  const cnfJkt = await calculateJwkThumbprint(dpopPublicJwk, "sha256");

  process.env.OAUTH2_DPOP_ENABLED = "true";
  process.env.OAUTH2_ISSUER_URL = "https://issuer.example/realms/daily-ev";
  process.env.OAUTH2_AUDIENCE = "daily-ev-api";
  process.env.OAUTH2_JWKS_JSON = JSON.stringify({ keys: [tokenPublicJwk] });
  process.env.OAUTH2_BYPASS_PATHS_CSV = "/health,/health/verbose";
  process.env.DATABASE_URL = `file:${ctx.dbPath}`;
  process.env.NEWSLETTER_NOSQL_PATH = ctx.newsletterPath;
  process.env.LLM_PROVIDER = "none";

  const { createApiRouter } = await import("../src/routes/api.js");
  prisma = (await import("../src/db/client.js")).prisma;
  const app = express();
  app.use(express.json());
  app.use(createApiRouter());

  const issueAccessToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    return await new SignJWT({
      scope: "openid profile email",
      cnf: { jkt: cnfJkt },
      azp: "daily-ev-spa",
    })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setIssuer("https://issuer.example/realms/daily-ev")
      .setAudience("daily-ev-api")
      .setSubject("user-123")
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(tokenPrivateKey);
  };

  const issueDpopProof = async (accessToken: string, htu: string) => {
    const ath = createHash("sha256").update(accessToken).digest("base64url");
    const now = Math.floor(Date.now() / 1000);
    return await new SignJWT({
      htm: "GET",
      htu,
      iat: now,
      jti: randomUUID(),
      ath,
    })
      .setProtectedHeader({
        alg: "ES256",
        typ: "dpop+jwt",
        jwk: dpopPublicJwk,
      })
      .sign(dpopPrivateKey);
  };

  return {
    app,
    issueAccessToken,
    issueDpopProof,
  };
}

describe("oauth dpop auth middleware", () => {
  it("keeps /health public even when oauth dpop auth is enabled", async () => {
    const { app } = await buildProtectedApp();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("rejects protected endpoint when DPoP token is missing", async () => {
    const { app } = await buildProtectedApp();
    const res = await request(app).get("/articles/page?limit=1&includeAllDates=true");
    expect(res.status).toBe(401);
    expect(String(res.body?.code || "")).toBe("invalid_token");
  });

  it("accepts valid oauth2 access token with matching DPoP proof", async () => {
    const { app, issueAccessToken, issueDpopProof } = await buildProtectedApp();
    const accessToken = await issueAccessToken();
    const htu = "http://127.0.0.1/articles/page";
    const dpopProof = await issueDpopProof(accessToken, htu);

    const res = await request(app)
      .get("/articles/page?limit=1&includeAllDates=true")
      .set("host", "127.0.0.1")
      .set("authorization", `DPoP ${accessToken}`)
      .set("dpop", dpopProof);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body?.items)).toBe(true);
  });
});
