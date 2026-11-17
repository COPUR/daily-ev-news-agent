import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auditMock = vi.hoisted(() => ({
  connectionStarted: vi.fn(),
  connectionRejected: vi.fn(),
  callbackRejected: vi.fn(),
  callbackFailed: vi.fn(),
  callbackCompleted: vi.fn(),
  tokenRefreshed: vi.fn(),
  tokenRefreshFailed: vi.fn(),
  disconnected: vi.fn(),
}));

vi.mock("../src/services/xOAuth/index.js", () => ({ xOAuthService: vi.fn() }));
vi.mock("../src/services/platformAdmin/index.js", () => ({ platformAdminService: vi.fn() }));
vi.mock("../src/infrastructure/observability/xOAuthAudit.js", () => ({
  xOAuthAudit: auditMock,
}));

import {
  createXOAuthAdminRouter,
  createXOAuthCallbackRouter,
} from "../src/routes/xOAuth.js";

function serviceMock() {
  return {
    startConnection: vi.fn(async () => ({
      authorizationUrl: "https://x.com/i/oauth2/authorize?state=safe-state",
      expiresAt: "2026-08-08T18:10:00.000Z",
    })),
    completeCallback: vi.fn(async () => ({ connected: true, username: "ev_news_editorial" })),
    status: vi.fn(async () => ({ connected: true, username: "ev_news_editorial" })),
    refresh: vi.fn(async () => ({
      connected: true,
      username: "ev_news_editorial",
      refreshTokenManaged: true,
      accessTokenExpiresAt: "2026-08-08T20:00:00.000Z",
      refreshedAt: "2026-08-08T18:00:00.000Z",
    })),
    disconnect: vi.fn(async () => ({ connected: false, expectedUsername: "ev_news_editorial" })),
  };
}

describe("X OAuth routes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("consumes the public callback and redirects without leaking code or tokens", async () => {
    const service = serviceMock();
    const app = express();
    app.use(createXOAuthCallbackRouter(service));

    const response = await request(app)
      .get("/oauth/x/callback?code=authorization-secret&state=state-secret");

    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/dashboard/?x_oauth=connected");
    expect(response.text).not.toContain("authorization-secret");
    expect(service.completeCallback).toHaveBeenCalledWith({
      code: "authorization-secret",
      state: "state-secret",
    });
    expect(auditMock.callbackCompleted).toHaveBeenCalledWith({
      username: "ev_news_editorial",
      scopeCount: 0,
      accessTokenExpiresAt: null,
    });
    expect(auditMock.callbackCompleted).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: expect.anything(), state: expect.anything() }),
    );
  });

  it("returns only a stable error code after callback failure", async () => {
    const service = serviceMock();
    service.completeCallback.mockRejectedValue(Object.assign(new Error("token secret leaked"), {
      code: "x_account_mismatch",
      statusCode: 403,
    }));
    const app = express();
    app.use(createXOAuthCallbackRouter(service));

    const response = await request(app).get("/oauth/x/callback?code=secret&state=state");

    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/dashboard/?x_oauth=error&x_oauth_code=x_account_mismatch");
    expect(response.headers.location).not.toContain("token");
    expect(auditMock.callbackFailed).toHaveBeenCalledWith("x_account_mismatch");
  });

  it("rejects over-quota callback attempts before service or Mongo-backed state consumption", async () => {
    const service = serviceMock();
    const rateLimit = vi.fn(() => ({ allowed: false as const, retryAfterSeconds: 45 }));
    const app = express();
    app.use(createXOAuthCallbackRouter(service, rateLimit));

    const response = await request(app).get("/oauth/x/callback?code=random&state=random");

    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("45");
    expect(response.body).toEqual({
      detail: "X OAuth callback rate limit exceeded",
      code: "x_oauth_callback_rate_limited",
    });
    expect(service.completeCallback).not.toHaveBeenCalled();
    expect(auditMock.callbackCompleted).not.toHaveBeenCalled();
  });

  it("protects connect, status, refresh, and disconnect through the admin boundary", async () => {
    const service = serviceMock();
    const authorize = vi.fn(async () => undefined);
    const app = express();
    app.use(express.json());
    app.use(createXOAuthAdminRouter(service, authorize));

    const connect = await request(app).post("/oauth/x/connect");
    const status = await request(app).get("/oauth/x/status");
    const refresh = await request(app).post("/oauth/x/refresh");
    const disconnect = await request(app).delete("/oauth/x/connection");

    expect(connect.status).toBe(200);
    expect(status.status).toBe(200);
    expect(refresh.status).toBe(200);
    expect(refresh.body).toEqual(expect.objectContaining({
      connected: true,
      refreshTokenManaged: true,
    }));
    expect(refresh.text).not.toContain("secret");
    expect(disconnect.status).toBe(200);
    expect(authorize).toHaveBeenCalledTimes(4);
    expect(auditMock.connectionStarted).toHaveBeenCalledWith({
      expectedUsername: "ev_news_editorial",
      scopeCount: 4,
      expiresAt: "2026-08-08T18:10:00.000Z",
    });
    expect(auditMock.disconnected).toHaveBeenCalledWith("ev_news_editorial");
    expect(auditMock.tokenRefreshed).toHaveBeenCalledWith({
      username: "ev_news_editorial",
      accessTokenExpiresAt: "2026-08-08T20:00:00.000Z",
      refreshedAt: "2026-08-08T18:00:00.000Z",
    });
  });

  it("returns and audits only a stable code when refresh fails", async () => {
    const service = serviceMock();
    service.refresh.mockRejectedValue(Object.assign(new Error("refresh_token=secret"), {
      code: "x_token_refresh_failed",
      statusCode: 401,
    }));
    const app = express();
    app.use(express.json());
    app.use(createXOAuthAdminRouter(service, vi.fn(async () => undefined)));

    const response = await request(app).post("/oauth/x/refresh");

    expect(response.status).toBe(401);
    expect(response.body).toEqual(expect.objectContaining({ code: "x_token_refresh_failed" }));
    expect(response.text).not.toContain("refresh_token=secret");
    expect(auditMock.tokenRefreshFailed).toHaveBeenCalledWith("x_token_refresh_failed");
  });
});
