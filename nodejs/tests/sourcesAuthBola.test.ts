import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("sources route BOLA / authorization boundary", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH = "true";
    process.env.INTERNAL_AUTH_JWT_SECRET = "test-sources-auth-secret-32-chars-minimum";
    process.env.INTERNAL_AUTH_USERNAME = "owner";
    process.env.INTERNAL_AUTH_PASSWORD = "test-operator-password-123";
  });

  async function buildTestApp(authorizeImpl: () => Promise<void>) {
    vi.doMock("../src/services/platformAdmin/index.js", () => ({
      platformAdminService: () => ({
        authorizeSecretAdminAccess: vi.fn(authorizeImpl),
      }),
    }));
    vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
      PipelineLogModel: { aggregate: vi.fn(async () => []) },
      SourceModel: {
        find: vi.fn(() => ({ sort: () => ({ lean: async () => [] }) })),
        countDocuments: vi.fn(async () => 0),
        findById: vi.fn(() => ({ lean: async () => ({ _id: "64b000000000000000000001", name: "Electrek", sourceType: "rss", enabled: true }) })),
        findOneAndUpdate: vi.fn(() => ({ lean: async () => ({ _id: "64b000000000000000000001", name: "Electrek", sourceType: "rss", enabled: false }) })),
        deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
        exists: vi.fn(async () => null),
        create: vi.fn(async (doc: any) => ({ toObject: () => ({ _id: "64b000000000000000000099", ...doc }) })),
      },
    }));

    const { createSourcesRouter } = await import("../src/routes/sources.js");
    const app = express();
    app.use(express.json());
    app.use(createSourcesRouter());
    return app;
  }

  it("rejects unauthenticated source toggle, delete, create, update, and x api-request calls with 401", async () => {
    const { InternalAuthError } = await import("../src/services/internalAuth.js");
    const app = await buildTestApp(async () => {
      throw new InternalAuthError(401, "auth_required", "Sign in with passkey or Authorization: Bearer token");
    });

    const sourceId = "64b000000000000000000001";
    const toggleRes = await request(app).post(`/sources/${sourceId}/toggle?enabled=false`);
    expect(toggleRes.status).toBe(401);

    const deleteRes = await request(app).delete(`/sources/${sourceId}`);
    expect(deleteRes.status).toBe(401);

    const createRes = await request(app).post("/sources").send({ name: "Evil", sourceType: "rss", config: { url: "https://example.test/rss" } });
    expect(createRes.status).toBe(401);

    const updateRes = await request(app).put(`/sources/${sourceId}`).send({ enabled: false });
    expect(updateRes.status).toBe(401);

    const xReqRes = await request(app).post("/x/api-request").send({ query: "ev" });
    expect(xReqRes.status).toBe(401);
  });

  it("allows source toggle and delete when operator auth succeeds", async () => {
    const app = await buildTestApp(async () => undefined);
    const sourceId = "64b000000000000000000001";

    const toggleRes = await request(app)
      .post(`/sources/${sourceId}/toggle?enabled=false`)
      .set("Authorization", "Bearer valid-operator-jwt");
    expect(toggleRes.status).toBe(200);
    expect(toggleRes.body.enabled).toBe(false);

    const deleteRes = await request(app)
      .delete(`/sources/${sourceId}`)
      .set("Authorization", "Bearer valid-operator-jwt");
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);
  });
});
