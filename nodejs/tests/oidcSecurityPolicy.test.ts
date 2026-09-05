import { describe, expect, it } from "vitest";
import {
  assertAllowedAsymmetricJwtAlgorithm,
  buildCanonicalDpopHtu,
  normalizeIssuerBoundJwksUri,
  normalizeOAuthPublicOrigin,
  normalizeOidcIssuer,
} from "../src/security/oidcSecurityPolicy.js";

describe("OIDC and DPoP security policy", () => {
  it("allows only explicit asymmetric signature algorithms", () => {
    expect(assertAllowedAsymmetricJwtAlgorithm("RS256", "token")).toBe("RS256");
    expect(assertAllowedAsymmetricJwtAlgorithm("EdDSA", "proof")).toBe("EdDSA");
    expect(() => assertAllowedAsymmetricJwtAlgorithm("HS256", "token")).toThrow(/asymmetric allowlist/);
    expect(() => assertAllowedAsymmetricJwtAlgorithm("none", "proof")).toThrow(/asymmetric allowlist/);
  });

  it("builds htu from the configured public origin and request path only", () => {
    const origin = normalizeOAuthPublicOrigin("https://API.Example.test:443");
    expect(origin).toBe("https://api.example.test");
    expect(buildCanonicalDpopHtu(origin, "/api/news?page=2#ignored")).toBe(
      "https://api.example.test/api/news",
    );
    expect(() => buildCanonicalDpopHtu(origin, "//attacker.example/news")).toThrow(/origin-relative/);
  });

  it("rejects non-origin public URLs and insecure public transport", () => {
    expect(() => normalizeOAuthPublicOrigin("https://api.example.test/base")).toThrow(/only scheme/);
    expect(() => normalizeOAuthPublicOrigin("https://user:secret@api.example.test")).toThrow(/credentials/);
    expect(() => normalizeOAuthPublicOrigin("http://api.example.test")).toThrow(/HTTPS/);
  });

  it("requires a secure JWKS endpoint on the issuer origin and beneath its path", () => {
    const issuer = normalizeOidcIssuer("https://identity.example.test/realms/news/");
    expect(issuer).toBe("https://identity.example.test/realms/news");
    expect(normalizeIssuerBoundJwksUri({
      issuer,
      jwksUri: "https://identity.example.test/realms/news/protocol/openid-connect/certs",
    })).toBe("https://identity.example.test/realms/news/protocol/openid-connect/certs");
    expect(() => normalizeIssuerBoundJwksUri({
      issuer,
      jwksUri: "https://keys.attacker.example/certs",
    })).toThrow(/issuer origin/);
    expect(() => normalizeIssuerBoundJwksUri({
      issuer,
      jwksUri: "https://identity.example.test/other/certs",
    })).toThrow(/issuer path/);
  });

  it("permits insecure transport only for explicit non-production loopback use", () => {
    const issuer = "http://127.0.0.1:8080/realms/news";
    expect(() => normalizeOidcIssuer(issuer)).toThrow(/HTTPS/);
    expect(normalizeIssuerBoundJwksUri({
      issuer,
      jwksUri: "http://127.0.0.1:8080/realms/news/certs",
      allowHttpLoopback: true,
    })).toBe("http://127.0.0.1:8080/realms/news/certs");
    expect(() => normalizeIssuerBoundJwksUri({
      issuer: "http://identity.example.test/realms/news",
      jwksUri: "http://identity.example.test/realms/news/certs",
      allowHttpLoopback: true,
    })).toThrow(/HTTPS/);
  });
});
