import { exportJWK, generateKeyPair, SignJWT } from "jose";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { McpOidcTokenVerifier } from "../src/infrastructure/security/mcpOidcTokenVerifier.js";

async function fixture(options: { azp?: string; clientId?: string; subject?: string } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "mcp-test-key";
  const issuer = "https://id.example.test/realms/daily-ev";
  const audience = "https://mcp.example.test/mcp";
  const token = await new SignJWT({
    scope: "daily-ev:editorial:read daily-ev:editorial:review daily-ev:x:publish",
    azp: options.azp ?? "grok-editorial-client",
    ...(options.clientId ? { client_id: options.clientId } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(options.subject ?? "operator-42")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { issuer, audience, token, jwksJson: JSON.stringify({ keys: [publicJwk] }) };
}

describe("McpOidcTokenVerifier", () => {
  it("binds a valid audience-scoped token to its OAuth subject without exposing claims as authority", async () => {
    const input = await fixture();
    const verifier = new McpOidcTokenVerifier({
      issuer: input.issuer,
      audience: input.audience,
      resource: input.audience,
      jwksJson: input.jwksJson,
    });

    const auth = await verifier.verifyAccessToken(input.token);

    expect(auth).toMatchObject({
      clientId: "grok-editorial-client",
      scopes: [
        "daily-ev:editorial:read",
        "daily-ev:editorial:review",
        "daily-ev:x:publish",
      ],
      extra: { subject: "operator-42" },
    });
    expect(auth.resource?.toString()).toBe(input.audience);
  });

  it("rejects a token minted for another audience", async () => {
    const input = await fixture();
    const verifier = new McpOidcTokenVerifier({
      issuer: input.issuer,
      audience: "https://other.example.test/mcp",
      resource: "https://other.example.test/mcp",
      jwksJson: input.jwksJson,
    });

    await expect(verifier.verifyAccessToken(input.token)).rejects.toThrow();
  });

  it("rejects disagreeing azp and client_id attribution claims", async () => {
    const input = await fixture({ azp: "client-a", clientId: "client-b" });
    const verifier = new McpOidcTokenVerifier({
      issuer: input.issuer,
      audience: input.audience,
      resource: input.audience,
      jwksJson: input.jwksJson,
    });

    await expect(verifier.verifyAccessToken(input.token)).rejects.toThrow(/claims disagree/);
  });

  it("rejects control characters and oversized token input", async () => {
    const input = await fixture({ subject: `operator\u0000suffix` });
    const verifier = new McpOidcTokenVerifier({
      issuer: input.issuer,
      audience: input.audience,
      resource: input.audience,
      jwksJson: input.jwksJson,
    });

    await expect(verifier.verifyAccessToken(input.token)).rejects.toThrow(/sub claim is invalid/);
    await expect(verifier.verifyAccessToken("x".repeat(16_385))).rejects.toThrow(/exceeds/);
  });

  it("rejects symmetric access-token algorithms even with a matching inline key", async () => {
    const secret = crypto.randomBytes(32);
    const key = {
      kty: "oct",
      k: secret.toString("base64url"),
      kid: "symmetric-test-key",
      alg: "HS256",
    };
    const issuer = "https://id.example.test/realms/daily-ev";
    const audience = "https://mcp.example.test/mcp";
    const token = await new SignJWT({ azp: "client" })
      .setProtectedHeader({ alg: "HS256", kid: key.kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject("operator")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(secret);
    const verifier = new McpOidcTokenVerifier({
      issuer,
      audience,
      resource: audience,
      jwksJson: JSON.stringify({ keys: [key] }),
    });

    await expect(verifier.verifyAccessToken(token)).rejects.toThrow();
  });

  it("rejects remote JWKS endpoints outside the issuer boundary", () => {
    expect(() => new McpOidcTokenVerifier({
      issuer: "https://id.example.test/realms/daily-ev",
      audience: "daily-ev-api",
      resource: "https://api.example.test/mcp",
      jwksUri: "https://keys.attacker.example/jwks.json",
    })).toThrow(/issuer origin/);
  });

  it("allows loopback HTTP JWKS only when explicitly enabled", () => {
    const config = {
      issuer: "http://127.0.0.1:8080/realms/daily-ev",
      audience: "daily-ev-api",
      resource: "http://127.0.0.1:3001/mcp",
      jwksUri: "http://127.0.0.1:8080/realms/daily-ev/certs",
    };
    expect(() => new McpOidcTokenVerifier(config)).toThrow(/HTTPS/);
    expect(() => new McpOidcTokenVerifier({ ...config, allowHttpLoopback: true })).not.toThrow();
  });
});
