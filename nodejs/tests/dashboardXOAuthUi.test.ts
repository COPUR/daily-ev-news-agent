import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
const app = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
const credentialPolicies = fs.readFileSync(
  path.resolve("public/dashboard/credentialPolicies.js"),
  "utf8",
);

describe("dashboard X OAuth2 setup", () => {
  it("provides confidential-client fields and explicit connection controls", () => {
    expect(html).toContain('id="setupXOAuthClientId"');
    expect(html).toContain('id="setupXOAuthClientSecret"');
    expect(html).toContain('id="setupXConnectBtn"');
    expect(html).toContain('id="setupXRefreshTokenBtn"');
    expect(html).toContain('id="setupXDisconnectBtn"');
    expect(html).toContain('id="setupXOAuthRedirectUri"');
    expect(html).not.toContain('value="http://127.0.0.1:8000/oauth/x/callback"');
  });

  it("stores both client credentials through the runtime-secret API and starts PKCE", () => {
    expect(app).toContain('["setupXOAuthClientId", "TWITTER_OAUTH2_CLIENT_ID"]');
    expect(app).toContain('"TWITTER_OAUTH2_CLIENT_SECRET"');
    expect(app).toContain('fetchJson("/oauth/x/connect"');
    expect(app).toContain('fetchJson("/oauth/x/status"');
    expect(app).toContain('fetchJson("/oauth/x/refresh", { method: "POST" })');
    expect(app).not.toContain('["TWITTER_OAUTH2_CLIENT_ID", clientId]');
    expect(app).not.toMatch(/localStorage\.setItem\([^\n]*TWITTER_OAUTH2/);
  });

  it("reuses write-only client credentials already stored by the backend", () => {
    expect(app).toContain("async function saveSetupXConnection({ allowExisting = false } = {})");
    expect(app).toContain("await saveSetupXConnection({ allowExisting: true })");
    expect(app).toContain("if (!savedCount && !allowExisting)");
    expect(app).not.toContain('throw new Error("Provide the X OAuth2 Client ID.")');
  });

  it("rejects Unicode homoglyphs in the X client ID before writing it", () => {
    expect(app).toContain("secretKey === X_OAUTH_CLIENT_ID_KEY");
    expect(app).toContain("validateXOAuthClientIdDraft(value)");
    expect(credentialPolicies).toContain('/^[\\x21-\\x7e]{1,512}$/');
    expect(credentialPolicies).toContain("Automatic replacement is disabled");
    expect(credentialPolicies).not.toContain("normalize(");
  });

  it("sends the passkey-issued admin token to X OAuth management endpoints", () => {
    expect(app).toContain('cleanPath === "/oauth/x/connect"');
    expect(app).toContain('cleanPath === "/oauth/x/status"');
    expect(app).toContain('cleanPath === "/oauth/x/refresh"');
    expect(app).toContain('cleanPath === "/oauth/x/connection"');
    expect(app).not.toContain('cleanPath.startsWith("/oauth/x/")');
    expect(app).toContain("headers.Authorization = `Bearer ${state.internalAuth.token}`");
    expect(app).toContain('headers["X-Internal-Authorization"] = `Bearer ${state.internalAuth.token}`');
    expect(app).toContain("trustedApiRequestUrl(trustedApiBase, normalizedPath)");
    expect(app).not.toContain("dashboardApiBaseOverride");
  });

  it("keeps refresh tokens server-managed and out of forms and browser storage", () => {
    expect(html).not.toMatch(/<input[^>]+refreshToken/i);
    expect(app).not.toMatch(/localStorage\.setItem\([^\n]*refresh/i);
    expect(app).not.toMatch(/sessionStorage\.setItem\([^\n]*refresh/i);
    expect(app).not.toContain("sessionStorage.setItem");
    expect(app).toContain("refreshTokenManaged");
  });

  it("allows only credential-free HTTP(S) targets in dashboard links", () => {
    expect(app).toContain("function safeExternalHref(value)");
    expect(app).toContain("!['http:', 'https:'].includes(parsed.protocol)");
    expect(app).toContain("parsed.username || parsed.password");
    expect(app).toContain("manualComposer.href = safeExternalHref(request.manualComposerUrl)");
    expect(app).not.toMatch(
      /href="\$\{escapeHtml\((?:article\.url|item\.url|link\.url|prepared\.xPostUrl|urlProbe)/,
    );
  });
});
