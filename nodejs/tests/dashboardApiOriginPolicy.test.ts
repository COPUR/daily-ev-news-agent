import { describe, expect, it } from "vitest";
import {
  resolveTrustedApiBase,
  trustedApiRequestUrl,
} from "../public/dashboard/apiOriginPolicy.js";

const productionDashboard = {
  origin: "https://dashboard.example.test",
  pathname: "/dashboard/",
  search: "",
};

describe("dashboard API origin policy", () => {
  it("ignores a crafted apiBase query and remains bound to the serving origin", () => {
    expect(resolveTrustedApiBase({
      ...productionDashboard,
      search: "?apiBase=https%3A%2F%2Fattacker.example",
    })).toBe("https://dashboard.example.test");
  });

  it("accepts only a build-owned HTTPS base or an explicit loopback HTTP base", () => {
    expect(resolveTrustedApiBase(
      productionDashboard,
      "https://api.example.test/sarjet/api",
    )).toBe("https://api.example.test/sarjet/api");
    expect(resolveTrustedApiBase(
      { origin: "http://localhost:8000", pathname: "/dashboard/" },
      "/api",
    )).toBe("http://localhost:8000/api");
    expect(resolveTrustedApiBase(
      { origin: "http://127.0.0.1:8000", pathname: "/dashboard/" },
    )).toBe("http://127.0.0.1:8000");
  });

  it("rejects insecure, credential-bearing, query-bearing, and scheme-relative bases", () => {
    expect(() => resolveTrustedApiBase(productionDashboard, "http://api.example.test"))
      .toThrow("must use HTTPS except on loopback");
    expect(() => resolveTrustedApiBase(productionDashboard, "https://user:secret@api.example.test"))
      .toThrow("cannot contain credentials");
    expect(() => resolveTrustedApiBase(productionDashboard, "https://api.example.test?tenant=other"))
      .toThrow("cannot contain credentials, a query, or a fragment");
    expect(() => resolveTrustedApiBase(productionDashboard, "//attacker.example"))
      .toThrow("must be an absolute HTTP(S) URL or a root-relative path");
  });

  it("never permits an absolute per-request target to override the trusted base", () => {
    expect(trustedApiRequestUrl(
      "https://api.example.test",
      "/auth/passkeys/authentication/options",
    )).toBe("https://api.example.test/auth/passkeys/authentication/options");
    expect(() => trustedApiRequestUrl(
      "https://api.example.test",
      "https://attacker.example/auth/passkeys/authentication/verify",
    )).toThrow("must use relative paths");
  });
});
