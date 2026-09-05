import { describe, expect, it } from "vitest";
import { type UiAuthConfig, validateUiAuthConfig } from "./config";

function validConfig(overrides: Partial<UiAuthConfig> = {}): UiAuthConfig {
  return {
    apiBaseUrl: "https://api.example.test",
    authDisabled: false,
    issuer: "https://identity.example.test/realms/daily-ev",
    clientId: "daily-ev-spa",
    scopes: "openid articles:read",
    redirectUri: "https://dashboard.example.test/",
    postLogoutRedirectUri: "https://dashboard.example.test/",
    legacyDashboardUrl: "https://api.example.test/dashboard/",
    ...overrides,
  };
}

describe("validateUiAuthConfig", () => {
  it("accepts secure production origins", () => {
    expect(validateUiAuthConfig(validConfig(), "https://dashboard.example.test")).toEqual(validConfig());
  });

  it("rejects insecure production issuer and API origins", () => {
    expect(() => validateUiAuthConfig(
      validConfig({ issuer: "http://identity.example.test/realms/daily-ev" }),
      "https://dashboard.example.test",
    )).toThrow(/HTTPS/);
    expect(() => validateUiAuthConfig(
      validConfig({ apiBaseUrl: "http://api.example.test" }),
      "https://dashboard.example.test",
    )).toThrow(/HTTPS/);
  });

  it("rejects cross-origin callbacks and production auth bypass", () => {
    expect(() => validateUiAuthConfig(
      validConfig({ redirectUri: "https://attacker.example/callback" }),
      "https://dashboard.example.test",
    )).toThrow(/exact browser origin/);
    expect(() => validateUiAuthConfig(
      validConfig({ authDisabled: true, issuer: "" }),
      "https://dashboard.example.test",
    )).toThrow(/exact loopback/);
  });

  it("permits plain HTTP only when both browser and services are exact loopback", () => {
    const local = validConfig({
      apiBaseUrl: "http://127.0.0.1:8000",
      issuer: "http://localhost:8080/realms/daily-ev",
      redirectUri: "http://127.0.0.1:5173/",
      postLogoutRedirectUri: "http://127.0.0.1:5173/",
      legacyDashboardUrl: "http://127.0.0.1:8000/dashboard/",
    });
    expect(validateUiAuthConfig(local, "http://127.0.0.1:5173")).toEqual(local);
    expect(() => validateUiAuthConfig(
      { ...local, issuer: "http://192.168.3.52:8080/realms/daily-ev" },
      "http://127.0.0.1:5173",
    )).toThrow(/HTTPS/);
  });

  it("requires openid and rejects credential-bearing configuration", () => {
    expect(() => validateUiAuthConfig(
      validConfig({ scopes: "articles:read" }),
      "https://dashboard.example.test",
    )).toThrow(/include openid/);
    expect(() => validateUiAuthConfig(
      validConfig({ apiBaseUrl: "https://user:pass@api.example.test" }),
      "https://dashboard.example.test",
    )).toThrow(/credential-free/);
  });
});
