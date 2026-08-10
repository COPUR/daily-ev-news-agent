import { describe, expect, it } from "vitest";

import { canonicalDashboardRedirectUrl } from "../src/infrastructure/http/dashboardCanonicalOrigin.js";

describe("dashboard canonical origin", () => {
  it("redirects loopback-IP dashboard requests to localhost and preserves callback state", () => {
    expect(canonicalDashboardRedirectUrl({
      hostname: "127.0.0.1",
      originalUrl: "/dashboard/?x_oauth=connected",
      appPort: 8000,
    })).toBe("http://localhost:8000/dashboard/?x_oauth=connected");

    expect(canonicalDashboardRedirectUrl({
      hostname: "::1",
      originalUrl: "/api/dashboard/?apiBase=%2Fapi",
      appPort: 8000,
    })).toBe("http://localhost:8000/api/dashboard/?apiBase=%2Fapi");
  });

  it("does not redirect canonical, non-dashboard, or public-domain requests", () => {
    expect(canonicalDashboardRedirectUrl({
      hostname: "localhost",
      originalUrl: "/dashboard/",
      appPort: 8000,
    })).toBeNull();
    expect(canonicalDashboardRedirectUrl({
      hostname: "127.0.0.1",
      originalUrl: "/oauth/x/callback?code=redacted",
      appPort: 8000,
    })).toBeNull();
    expect(canonicalDashboardRedirectUrl({
      hostname: "news.example.com",
      originalUrl: "/dashboard/",
      appPort: 8000,
    })).toBeNull();
  });

  it("rejects malformed ports and line-break injection", () => {
    expect(canonicalDashboardRedirectUrl({
      hostname: "127.0.0.1",
      originalUrl: "/dashboard/\r\nLocation:https://evil.example",
      appPort: 8000,
    })).toBeNull();
    expect(canonicalDashboardRedirectUrl({
      hostname: "127.0.0.1",
      originalUrl: "/dashboard/",
      appPort: 0,
    })).toBeNull();
  });
});
