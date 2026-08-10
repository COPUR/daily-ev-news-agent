import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { McpOidcTokenVerifier } from "../src/infrastructure/security/mcpOidcTokenVerifier.js";

async function fixture() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "mcp-test-key";
  const issuer = "https://id.example.test/realms/daily-ev";
  const audience = "https://mcp.example.test/mcp";
  const token = await new SignJWT({
    scope: "daily-ev:editorial:read daily-ev:editorial:review daily-ev:x:publish",
    azp: "grok-editorial-client",
  })
    .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("operator-42")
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
});
