import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { buildPipelineTrace } from "../src/services/pipelineTrace.js";
import { createPasskeyAuthRouter } from "../src/routes/passkeyAuth.js";
import { PasskeyAuthApplicationService } from "../src/services/passkeyAuth/service.js";
import { PasskeyCredentialConflictError } from "../src/services/passkeyAuth/ports.js";
import * as passkeyPorts from "../src/services/passkeyAuth/ports.js";
import { SimpleWebAuthnAdapter } from "../src/infrastructure/webauthn/simpleWebAuthnAdapter.js";
import { InternalAuthApplicationService } from "../src/services/internalAuth.js";
import { productionSecurityConfigurationErrors } from "../src/security/runtimeSecurity.js";
import * as pipelineService from "../src/services/pipeline.js";
import { PipelineLogModel, PipelineRunModel, RawItemModel, ArticleModel } from "../src/infrastructure/mongodb/models.js";

describe("DEN-87 H5 / DEN-90 / DEN-88 / DEN-89 MVP Bugfixes (TDD)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("DEN-87 H5: wall-clock durationMs on failed runs & non-silent restart recovery", () => {
    it("computes wall-clock durationMs = finishedAt - startedAt on failed runs in buildPipelineTrace and exposes failure.code", () => {
      const startedAt = new Date("2026-12-05T18:30:00.000Z");
      const finishedAt = new Date("2026-12-05T18:30:04.250Z");
      const trace = buildPipelineTrace({
        run: {
          _id: "run-failed-wallclock",
          status: "failed",
          trigger: "manual",
          startedAt,
          finishedAt,
          durationMs: null,
          errorsCount: 1,
          summary: {
            error: "Pipeline interrupted (process restart/shutdown) before completion.",
            failure: {
              code: "pipeline_interrupted_on_restart",
              stage: "run",
              message: "Pipeline interrupted (process restart/shutdown) before completion.",
            },
          },
        },
        logs: [],
      });

      expect(trace.run.durationMs).toBe(4250);
      expect((trace.run as any).failure?.code).toBe("pipeline_interrupted_on_restart");
    });

    it("persists wall-clock durationMs and explicit failure.code when recovering interrupted runs on startup", async () => {
      const now = new Date("2026-12-05T18:35:00.000Z");
      const startedAt = new Date("2026-12-05T18:33:00.000Z"); // only 2 min ago (<15m stale window)
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        vi.spyOn(PipelineRunModel, "find").mockReturnValue({
          select: () => ({
            lean: async () => [
              { _id: "run-interrupted-2m", startedAt, errorsCount: 0, summary: {} },
            ],
          }),
        } as any);
        vi.spyOn(RawItemModel, "countDocuments").mockResolvedValue(4 as any);
        vi.spyOn(ArticleModel, "countDocuments").mockResolvedValue(2 as any);
        const updateSpy = vi.spyOn(PipelineRunModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as any);
        const logSpy = vi.spyOn(PipelineLogModel, "create").mockResolvedValue({} as any);

        const result = await (pipelineService.recoverStalePipelineRuns as any)({ includeRecent: true });

        expect(result.recovered).toBe(1);
        expect(updateSpy).toHaveBeenCalledTimes(1);
        const setPayload = (updateSpy.mock.calls[0]?.[1] as any)?.$set;
        expect(setPayload.status).toBe("failed");
        expect(setPayload.durationMs).toBe(120_000);
        expect(setPayload.summary?.failure?.code).toBe("pipeline_interrupted_on_restart");
        expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
          runId: "run-interrupted-2m",
          level: "error",
          payload: expect.objectContaining({
            failureCode: "pipeline_interrupted_on_restart",
          }),
        }));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("DEN-90: passkey counter regression returns 401 instead of 500", () => {
    it("exports PasskeyCounterRegressionError and maps SimpleWebAuthn counter errors to HTTP 401 passkey_counter_regression", async () => {
      expect(typeof (passkeyPorts as any).PasskeyCounterRegressionError).toBe("function");

      const credentials = [{
        credentialId: "cred-cloned",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 16,
        username: "owner",
        userHandle: "handle-owner",
        rpId: "localhost",
        displayName: "Cloned key",
        deviceType: "singleDevice",
        backedUp: false,
        transports: ["internal"],
        bootstrapCredential: true,
        createdAt: new Date("2026-12-05T10:00:00.000Z"),
        lastUsedAt: null,
      }];
      const challenges = new Map<string, any>();
      const repository: passkeyPorts.PasskeyRepositoryPort = {
        countCredentials: vi.fn(async () => credentials.length),
        findUserHandle: vi.fn(async () => "handle-owner"),
        listCredentialsByRpId: vi.fn(async () => credentials),
        findCredential: vi.fn(async (id) => credentials.find((c) => c.credentialId === id) ?? null),
        createCredential: vi.fn(async () => undefined),
        updateCredentialUsage: vi.fn(async () => true),
        createChallenge: vi.fn(async (c) => { challenges.set(c.id, c); }),
        consumeChallenge: vi.fn(async (id) => {
          const c = challenges.get(id) ?? null;
          challenges.delete(id);
          return c;
        }),
      };

      const CounterErr = (passkeyPorts as any).PasskeyCounterRegressionError;
      const webAuthn: passkeyPorts.WebAuthnPort = {
        generateRegistrationOptions: vi.fn(async () => ({ options: {}, challenge: "c" })),
        verifyRegistration: vi.fn(async () => ({ verified: false, credential: null })),
        generateAuthenticationOptions: vi.fn(async () => ({ options: { challenge: "auth-chal" }, challenge: "auth-chal" })),
        verifyAuthentication: vi.fn(async () => {
          if (CounterErr) throw new CounterErr();
          throw new Error("Response counter value 16 was lower than expected 16");
        }),
      };

      const service = new PasskeyAuthApplicationService(repository, webAuthn, {
        username: "owner",
        rpName: "Daily EV News Agent",
        allowedOrigins: ["http://localhost:18000"],
        bootstrapEnabled: true,
        challengeTtlMs: 120_000,
      });

      const app = express();
      app.use(express.json());
      app.use(createPasskeyAuthRouter({
        service,
        enabled: true,
        isPrivateRequest: () => true,
        assertStatusRequestAllowed: () => undefined,
        assertCeremonyRequestAllowed: () => undefined,
        issueSession: vi.fn(),
      }));

      const opts = await request(app)
        .post("/auth/passkeys/authentication/options")
        .set("Origin", "http://localhost:18000")
        .send({})
        .expect(200);

      const res = await request(app)
        .post("/auth/passkeys/authentication/verify")
        .set("Origin", "http://localhost:18000")
        .send({ challengeId: opts.body.challengeId, response: { id: "cred-cloned" } });

      expect(res.status).toBe(401);
      expect(res.body.code).toMatch(/passkey_counter_regression|passkey_authentication_failed/);
      expect(res.body.detail).toContain("copied authenticator");
      expect(res.text).not.toContain("stack");

      // Also exercise PasskeyVerificationFailedError -> 401 (never 500)
      const VerifyErr = (passkeyPorts as any).PasskeyVerificationFailedError;
      vi.mocked(webAuthn.verifyAuthentication).mockRejectedValueOnce(new VerifyErr("bad sig"));
      const opts2 = await request(app)
        .post("/auth/passkeys/authentication/options")
        .set("Origin", "http://localhost:18000")
        .send({})
        .expect(200);
      await request(app)
        .post("/auth/passkeys/authentication/verify")
        .set("Origin", "http://localhost:18000")
        .send({ challengeId: opts2.body.challengeId, response: { id: "cred-cloned" } })
        .expect(401)
        .expect(({ body }) => expect(body.code).toBe("passkey_authentication_failed"));
    });

    it("surfaces a clear user-facing copied-authenticator message in dashboard app.js", () => {
      const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
      expect(appJs).toContain("passkey_counter_regression");
      expect(appJs).toContain("copied authenticator");
    });
  });

  describe("DEN-88: dedicated test operator identity never revokes owner's passkey session", () => {
    it("authenticating and logging out as INTERNAL_AUTH_TEST_USERNAME does not revoke primary operator session", async () => {
      const activeTokens = new Map<string, any>();
      const tokenRepo = {
        replaceActiveToken: vi.fn(async (token: any, replacedAt: Date) => {
          for (const existing of activeTokens.values()) {
            if (existing.username === token.username && existing.tokenActive) {
              existing.tokenActive = false;
              existing.revokedAt = replacedAt;
              existing.revokedReason = "replaced_on_authenticate";
            }
          }
          activeTokens.set(token.jti, { ...token, tokenActive: true, revokedAt: null });
        }),
        matchActiveTokenAndTouch: vi.fn(async (input: any) => {
          const row = activeTokens.get(input.jti);
          if (!row || !row.tokenActive || row.username !== input.username || row.tokenHash !== input.tokenHash) {
            return { kind: "miss" as const, reason: "inactive" as const };
          }
          return {
            kind: "matched" as const,
            token: {
              username: row.username,
              jti: row.jti,
              issuedAt: row.issuedAt,
              expiresAt: row.expiresAt,
            },
          };
        }),
        revokeActiveToken: vi.fn(async (input: any) => {
          const row = activeTokens.get(input.jti);
          if (!row || !row.tokenActive || row.username !== input.username) return false;
          row.tokenActive = false;
          row.revokedAt = input.revokedAt;
          return true;
        }),
      };
      const attemptRepo = {
        consumeRequest: vi.fn(async () => ({
          account: { rateLimited: false, rateRetryAfterMs: 0, lockRemainingMs: 0 },
          accountSource: { rateLimited: false, rateRetryAfterMs: 0, lockRemainingMs: 0 },
          rateLimited: false,
          rateRetryAfterMs: 0,
          lockRemainingMs: 0,
          rateLimitedBy: null,
          lockedBy: null,
        })),
        registerFailure: vi.fn(async () => ({
          account: { failedAttempts: 1, lockApplied: false, lockRemainingMs: 0 },
          accountSource: { failedAttempts: 1, lockApplied: false, lockRemainingMs: 0 },
          failedAttempts: 1,
          lockApplied: false,
          lockRemainingMs: 0,
          lockAppliedBy: null,
        })),
        clearSourceFailures: vi.fn(async () => undefined),
      };

      const prevEnv = {
        user: env.INTERNAL_AUTH_USERNAME,
        pass: env.INTERNAL_AUTH_PASSWORD,
        secret: env.INTERNAL_AUTH_JWT_SECRET,
        minMs: env.INTERNAL_AUTH_MIN_RESPONSE_MS,
        testUser: (env as any).INTERNAL_AUTH_TEST_USERNAME,
        testPass: (env as any).INTERNAL_AUTH_TEST_PASSWORD,
      };

      (env as any).INTERNAL_AUTH_USERNAME = "owner";
      (env as any).INTERNAL_AUTH_PASSWORD = "owner-test-password";
      (env as any).INTERNAL_AUTH_JWT_SECRET = "test-jwt-secret-for-unit-checks-only";
      (env as any).INTERNAL_AUTH_MIN_RESPONSE_MS = 0;
      (env as any).INTERNAL_AUTH_TEST_USERNAME = "den-test-operator";
      (env as any).INTERNAL_AUTH_TEST_PASSWORD = "test-operator-password";

      try {
        const auth = new InternalAuthApplicationService(tokenRepo as any, attemptRepo as any);
        const fakeReq = { ip: "127.0.0.1", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as any;

        const ownerSession = await auth.authenticatePasskeySubject("owner", fakeReq);
        const testSession = await auth.authenticate("den-test-operator", "test-operator-password", fakeReq);

        // the owner's passkey session must STILL be active!
        const ownerAuthorized = await auth.authorizeBearerToken(ownerSession.token);
        expect(ownerAuthorized.username).toBe("owner");

        // Logging out the test session must NOT revoke the owner's passkey session!
        await auth.logout({
          ...fakeReq,
          headers: { authorization: `Bearer ${testSession.token}` },
        } as any);
        const ownerStillAuthorized = await auth.authorizeBearerToken(ownerSession.token);
        expect(ownerStillAuthorized.username).toBe("owner");
      } finally {
        (env as any).INTERNAL_AUTH_USERNAME = prevEnv.user;
        (env as any).INTERNAL_AUTH_PASSWORD = prevEnv.pass;
        (env as any).INTERNAL_AUTH_JWT_SECRET = prevEnv.secret;
        (env as any).INTERNAL_AUTH_MIN_RESPONSE_MS = prevEnv.minMs;
        (env as any).INTERNAL_AUTH_TEST_USERNAME = prevEnv.testUser;
        (env as any).INTERNAL_AUTH_TEST_PASSWORD = prevEnv.testPass;
      }
    });

    it("live test scripts refuse to authenticate as 'ali' and default to isolated test port/env", () => {
      const apiLive = fs.readFileSync(path.resolve("tests/e2e/apiRegressionLive.mjs"), "utf8");
      const smokePy = fs.readFileSync(path.resolve("../deploy/local-deliverable/smoke_den_mvp.py"), "utf8");
      expect(apiLive).toContain("DEN_TEST_OPERATOR_USER");
      expect(apiLive).toContain("INTERNAL_AUTH_TEST_USERNAME");
      expect(apiLive).toMatch(/===?\s*["']ali["']/);
      expect(smokePy).toContain("DEN_TEST_OPERATOR_USER");
      expect(smokePy).toContain("INTERNAL_AUTH_TEST_USERNAME");
      expect(smokePy).toMatch(/==\s*["']ali["']/);
    });

    it("rejects INTERNAL_AUTH_TEST_PASSWORD in production configuration checks", () => {
      const errors = productionSecurityConfigurationErrors({
        NODE_ENV: "production",
        OAUTH2_DPOP_ENABLED: true,
        OAUTH2_BYPASS_PATHS: [],
        CORS_ALLOWED_ORIGINS: ["https://news.example.test"],
        APP_TRUST_PROXY_CIDRS: ["10.0.0.1/32"],
        INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["https://news.example.test"],
        INTERNAL_AUTH_PASSKEY_ENABLED: true,
        INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: false,
        INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: true,
        INTERNAL_AUTH_USERNAME: "owner",
        INTERNAL_AUTH_PASSWORD_HASH: "scrypt$c2FsdA==$aGFzaA==",
        INTERNAL_AUTH_JWT_SECRET: "a".repeat(32),
        MONGODB_URI: "mongodb+srv://user:pass@m1.example.test,m2.example.test,m3.example.test/db?tls=true",
        INTERNAL_AUTH_TEST_PASSWORD: "forbidden-in-production",
      } as any);
      expect(errors.join("; ")).toContain("INTERNAL_AUTH_TEST_PASSWORD");
    });
  });

  describe("DEN-89: e2e never claims bootstrap slot & private-network owner enrollment + passkey removal", () => {
    it("supports private-network-only one-time enrollment code redemption, listing, and deleting virtual passkeys", async () => {
      const credentials: passkeyPorts.PasskeyCredentialRecord[] = [{
        credentialId: "virt-cred-1",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 1,
        username: "owner",
        userHandle: "handle-owner",
        rpId: "localhost",
        displayName: "Playwright Virtual Test Passkey",
        deviceType: "multiDevice",
        backedUp: true,
        transports: ["internal"],
        bootstrapCredential: false,
        createdAt: new Date("2026-12-05T10:00:00.000Z"),
        lastUsedAt: null,
      }];
      const challenges = new Map<string, any>();
      const repository: passkeyPorts.PasskeyRepositoryPort & {
        listCredentialsByUsername?: (username: string) => Promise<passkeyPorts.PasskeyCredentialRecord[]>;
        deleteCredential?: (credentialId: string, username: string) => Promise<boolean>;
      } = {
        countCredentials: vi.fn(async () => credentials.length),
        findUserHandle: vi.fn(async () => "handle-owner"),
        listCredentialsByRpId: vi.fn(async (rpId) => credentials.filter((c) => c.rpId === rpId)),
        listCredentialsByUsername: vi.fn(async (username) => credentials.filter((c) => c.username === username)),
        findCredential: vi.fn(async (id) => credentials.find((c) => c.credentialId === id) ?? null),
        createCredential: vi.fn(async (cred) => {
          if (credentials.some((c) => c.credentialId === cred.credentialId)) throw new PasskeyCredentialConflictError();
          credentials.push(cred);
        }),
        deleteCredential: vi.fn(async (id, username) => {
          const idx = credentials.findIndex((c) => c.credentialId === id && c.username === username);
          if (idx === -1) return false;
          credentials.splice(idx, 1);
          return true;
        }),
        updateCredentialUsage: vi.fn(async () => true),
        createChallenge: vi.fn(async (c) => { challenges.set(c.id, c); }),
        consumeChallenge: vi.fn(async (id, ceremony, now) => {
          const c = challenges.get(id) ?? null;
          if (!c || c.ceremony !== ceremony || c.expiresAt <= now) return null;
          challenges.delete(id);
          return c;
        }),
      };

      const webAuthn: passkeyPorts.WebAuthnPort = {
        generateRegistrationOptions: vi.fn(async () => ({ options: {}, challenge: "c" })),
        verifyRegistration: vi.fn(async () => ({ verified: false, credential: null })),
        generateAuthenticationOptions: vi.fn(async () => ({ options: {}, challenge: "c" })),
        verifyAuthentication: vi.fn(async () => ({ verified: false, newCounter: 0, backedUp: false })),
      };

      const service = new PasskeyAuthApplicationService(repository as any, webAuthn, {
        username: "owner",
        rpName: "Daily EV News Agent",
        allowedOrigins: ["http://localhost:8000", "http://localhost:18000"],
        bootstrapEnabled: true,
        challengeTtlMs: 120_000,
      }) as any;

      expect(typeof service.createEnrollmentCode).toBe("function");
      expect(typeof service.redeemEnrollmentCode).toBe("function");
      expect(typeof service.listCredentials).toBe("function");
      expect(typeof service.deleteCredential).toBe("function");

      const created = await service.createEnrollmentCode({ origin: "http://localhost:8000", ttlMinutes: 15 });
      expect(created.code).toMatch(/^DEN-/);

      // Non-private network must be rejected (403)
      await expect(service.redeemEnrollmentCode({
        origin: "http://localhost:8000",
        privateNetwork: false,
        code: created.code,
      })).rejects.toMatchObject({ statusCode: 403, code: "passkey_private_network_required" });

      // Private network redeems once, replay fails
      const redeemed = await service.redeemEnrollmentCode({
        origin: "http://localhost:8000",
        privateNetwork: true,
        code: created.code,
      });
      expect(redeemed.username).toBe("owner");

      await expect(service.redeemEnrollmentCode({
        origin: "http://localhost:8000",
        privateNetwork: true,
        code: created.code,
      })).rejects.toMatchObject({ statusCode: 401 });

      const listed = await service.listCredentials();
      expect(listed).toHaveLength(1);
      expect(listed[0].isTestCredential).toBe(true);

      const deleted = await service.deleteCredential("virt-cred-1");
      expect(deleted).toEqual({ deleted: true, configuredCount: 0 });
      await expect(service.deleteCredential("missing-id")).rejects.toMatchObject({
        statusCode: 404,
        code: "passkey_credential_not_found",
      });

      // Verify HTTP router endpoints: GET /auth/passkeys, DELETE /auth/passkeys/:id, POST /auth/passkeys/enrollment-code/redeem
      const code2 = await service.createEnrollmentCode({ origin: "http://localhost:18000", ttlMinutes: 10 });
      const app = express();
      app.use(express.json());
      app.use(createPasskeyAuthRouter({
        service,
        enabled: true,
        isPrivateRequest: () => true,
        assertStatusRequestAllowed: () => undefined,
        assertCeremonyRequestAllowed: () => undefined,
        authorizeRequest: vi.fn(async (req) => ({
          username: String(req.headers["x-test-user"] || "owner"),
          jti: "jti-1",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date().toISOString(),
        })) as any,
        issueSession: vi.fn(async (username) => ({
          token: `jwt-for-${username}`,
          tokenType: "Bearer" as const,
          expiresInSeconds: 3600,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date().toISOString(),
        })),
      }));

      const redeemRes = await request(app)
        .post("/auth/passkeys/enrollment-code/redeem")
        .set("Origin", "http://localhost:18000")
        .send({ code: code2.code })
        .expect(200);
      expect(redeemRes.body).toMatchObject({ verified: true, username: "owner", token: "jwt-for-owner" });

      await request(app)
        .get("/auth/passkeys")
        .set("X-Test-User", "den-test-operator")
        .expect(403)
        .expect(({ body }) => expect(body.code).toBe("passkey_subject_invalid"));

      await request(app)
        .get("/auth/passkeys")
        .set("Authorization", "Bearer jwt-for-owner")
        .expect(200)
        .expect(({ body }) => expect(body.configuredCount).toBe(0));

      await request(app)
        .delete("/auth/passkeys/missing-id")
        .set("Authorization", "Bearer jwt-for-owner")
        .expect(404);
    });

    it("playwrightRegression.mjs defaults to :18000, refuses unauthenticated bootstrap, and labels/cleans up virtual passkey", () => {
      const pw = fs.readFileSync(path.resolve("tests/e2e/playwrightRegression.mjs"), "utf8");
      expect(pw).toContain("http://localhost:18000");
      expect(pw).toContain("Playwright Virtual Test Passkey");
      expect(pw).not.toMatch(/if\s*\(\s*passkeyStatusRes\.bootstrapAvailable\s*\)\s*\{\s*await\s+page\.click\("#adminAuthPasskeyRegisterBtn"\)/);
    });

    it("dashboard exposes one-time enrollment code unlock and passkey management without restoring password inputs", () => {
      const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
      const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
      expect(html).toContain('id="passkeyEnrollmentCodeInput"');
      expect(html).toContain('id="passkeyEnrollmentCodeBtn"');
      expect(html).toContain('id="adminPasskeyList"');
      expect(appJs).toContain("/auth/passkeys/enrollment-code/redeem");
      expect(appJs).toContain("/auth/passkeys");
    });
  });

  describe("DEN-91 & DEN-92: blocked/failing scrape source pause + Pipeline Summary zero counts and human wall-clock duration", () => {
    it("DEN-91: AVIA Newsroom catalog extracts press-release/blog articles from recorded HTML and Automobilwoche status:403 pauses with errorsCount=0 across consecutive manual runs", async () => {
      const { NEWS_SOURCE_CATALOG } = await import("../src/services/newsSources/catalog.js");
      const { extractUrlsFromHtml } = await import("../src/services/retrievalTools.js");
      const { runIngestionApplication } = await import("../src/services/ingestion/application.js");

      const avia = NEWS_SOURCE_CATALOG.find((s) => s.name === "AVIA Newsroom");
      expect(avia).toBeDefined();
      const aviaCfg = avia!.config as Record<string, any>;
      const recordedAviaHtml = `
        <html><body>
          <nav><a href="/about">About</a><a href="/press-release">Press</a></nav>
          <main>
            <a href="/press-release/autonomous-vehicle-industry-releases-2026-state-of-av-report">2026 State of AV Report</a>
            <a href="/blog/takeaways-from-autonomy-summit-26">Autonomy Summit 26</a>
          </main>
        </body></html>
      `;
      const extracted = extractUrlsFromHtml({
        html: recordedAviaHtml,
        baseUrl: "https://www.theavindustry.org/press-release",
        selectors: aviaCfg.articleLinkSelectors,
        sameDomainOnly: true,
        allowPatterns: aviaCfg.allowPatterns,
        denyPatterns: aviaCfg.denyPatterns,
        limit: 50,
      });
      expect(extracted.map((l) => l.href)).toEqual([
        "https://theavindustry.org/press-release/autonomous-vehicle-industry-releases-2026-state-of-av-report",
        "https://theavindustry.org/blog/takeaways-from-autonomy-summit-26",
      ]);

      // Automobilwoche 403 block (status:403) enters backoff on run 1 and stays paused across runs 2 and 3 with errorsCount=0
      let storedNextAttemptAt: Date | null = null;
      let storedFailures = 0;
      let storedOutcome: "success" | "failed" | "skipped" | "blocked" | null = null;
      let storedError: string | null = null;
      let connectorCalls = 0;

      for (let runIdx = 1; runIdx <= 3; runIdx += 1) {
        const res = await runIngestionApplication({
          runId: `run-amw-${runIdx}`,
          lookbackDays: 3,
          respectPolling: false,
          requestRateLimitMs: 0,
          connectors: {
            scrape: async () => {
              connectorCalls += 1;
              return {
                records: [],
                warnings: ["source_blocked:https://www.automobilwoche.de/nachrichten:status:403"],
                errors: ["Could not fetch list page: https://www.automobilwoche.de/nachrichten"],
              };
            },
          },
          persistence: {
            listEnabledSources: async () => [{
              id: "src-amw",
              name: "Automobilwoche (Scrape)",
              sourceType: "scrape",
              pollingMinutes: 360,
              lastFetchedAt: null,
              nextAttemptAt: storedNextAttemptAt,
              consecutiveFailures: storedFailures,
              lastAttemptOutcome: storedOutcome,
              lastAttemptError: storedError,
              config: { listUrls: ["https://www.automobilwoche.de/nachrichten"] },
            }],
            appendRawItem: async () => ({ id: "1", created: false }),
            updateSourceConfig: async () => undefined,
            recordSourceAttempt: async (_id, attempt) => {
              storedNextAttemptAt = attempt.nextAttemptAt;
              storedFailures = attempt.consecutiveFailures;
              storedOutcome = attempt.outcome;
              storedError = attempt.error;
            },
          },
          logger: { logStep: async () => undefined },
          now: new Date(Date.parse("2026-12-05T19:00:00.000Z") + runIdx * 60_000),
          normalizeUrl: (u) => u,
        });
        expect(res.errorsCount).toBe(0);
        expect((res.sources[0] as any).pausedReason).toContain("source paused:");
      }
      expect(connectorCalls).toBe(1);
    });

    it("DEN-91: pauses repeatedly-failing/blocked scrape sources across manual runs with source paused reason and errorsCount=0", async () => {
      const { runIngestionApplication } = await import("../src/services/ingestion/application.js");
      const sources = [{
        id: "src-avia",
        name: "AVIA Newsroom",
        sourceType: "scrape",
        pollingMinutes: 360,
        lastFetchedAt: null,
        lastAttemptAt: new Date("2026-12-05T18:40:00.000Z"),
        nextAttemptAt: new Date("2026-12-05T22:40:00.000Z"),
        consecutiveFailures: 2,
        lastAttemptOutcome: "failed" as const,
        lastAttemptError: "Could not fetch list page: https://www.theavindustry.org/news",
        config: { listUrls: ["https://www.theavindustry.org/news"], articleLinkSelectors: ["a[href*='/news/']"] },
      }];
      const calls: string[] = [];
      const logs: any[] = [];
      const result = await runIngestionApplication({
        runId: "run-manual-paused",
        lookbackDays: 3,
        respectPolling: false,
        requestRateLimitMs: 0,
        connectors: {
          scrape: async (_cfg, name) => {
            calls.push(name);
            return { records: [], warnings: [], errors: ["Could not fetch list page: https://www.theavindustry.org/news"] };
          },
        },
        persistence: {
          listEnabledSources: async () => sources as any,
          appendRawItem: async () => ({ id: "1", created: false }),
          updateSourceConfig: async () => undefined,
          recordSourceAttempt: async () => undefined,
        },
        logger: { logStep: async (l) => { logs.push(l); } },
        now: new Date("2026-12-05T18:50:00.000Z"),
        normalizeUrl: (u) => u,
      });

      expect(calls).toHaveLength(0);
      expect(result.errorsCount).toBe(0);
      expect(result.sources[0]).toMatchObject({
        skipped: true,
        skipReason: "backoff",
        pausedReason: expect.stringContaining("source paused:"),
      });
    });

    it("DEN-92: app.js escapeHtml preserves numeric 0 and Pipeline Summary formats 218737ms as 3m 39s", async () => {
      const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
      const escMatch = appJs.match(/function escapeHtml\(value\)\s*\{[\s\S]*?\n\}/);
      expect(escMatch?.[0]).toBeTruthy();
      const fmtMatch = appJs.match(/function formatDurationMs\(durationMs\)\s*\{[\s\S]*?\n\}/);
      expect(fmtMatch?.[0]).toBeTruthy();
      const escapeHtmlFn = new Function(`return (${escMatch![0]})`)();
      const formatDurationFn = new Function(`return (${fmtMatch![0]})`)();
      expect(escapeHtmlFn(0)).toBe("0");
      expect(formatDurationFn(218737)).toBe("3m 39s");
      expect(appJs).toContain("formatDurationMs(summary.durationMs)");
      expect(appJs).toContain("source paused:");
    });
  });
});
