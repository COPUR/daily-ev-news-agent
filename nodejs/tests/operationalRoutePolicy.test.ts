import { describe, expect, it } from "vitest";
import {
  assertOperationalRoutesProtected,
  unsafeOperationalOAuthBypassPaths,
} from "../src/security/operationalRoutePolicy.js";

describe("protected operational route policy", () => {
  it("detects root and API-prefixed verbose-health and metrics bypasses", () => {
    expect(unsafeOperationalOAuthBypassPaths([
      "/health",
      "/health/verbose/",
      "/API/METRICS",
      "/articles/page",
    ])).toEqual(["/health/verbose", "/metrics"]);
  });

  it("fails fast for unsafe production bypass configuration", () => {
    expect(() => assertOperationalRoutesProtected({
      nodeEnv: "production",
      oauthDpopEnabled: true,
      bypassPaths: ["/health", "/health/verbose"],
    })).toThrow(/Operational OAuth bypass configuration rejected.*\/health\/verbose/);
  });

  it("accepts status-only liveness as the sole production health bypass", () => {
    expect(() => assertOperationalRoutesProtected({
      nodeEnv: "production",
      oauthDpopEnabled: true,
      bypassPaths: ["/health"],
    })).not.toThrow();
  });

  it("preserves local behavior when OAuth is disabled", () => {
    expect(() => assertOperationalRoutesProtected({
      nodeEnv: "test",
      oauthDpopEnabled: false,
      bypassPaths: ["/health/verbose", "/metrics"],
    })).not.toThrow();
  });
});
