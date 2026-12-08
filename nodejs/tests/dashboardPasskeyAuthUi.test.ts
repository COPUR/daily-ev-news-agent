import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
const app = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");

describe("dashboard passkey operator access", () => {
  it("replaces username/password entry with a passkey-first ceremony", () => {
    expect(html).toContain('id="internalAuthPasskeyBtn"');
    expect(html).toContain('id="internalAuthPasskeyRegisterBtn"');
    expect(html).toContain('id="internalAuthPasskeyStatus"');
    expect(html).not.toContain('id="internalAuthUserInput"');
    expect(html).not.toContain('id="internalAuthPassInput"');
    expect(html).not.toContain('id="adminAuthUserInput"');
    expect(html).not.toContain('id="adminAuthPassInput"');
  });

  it("uses WebAuthn browser APIs and existing in-memory JWT session handling", () => {
    expect(app).toContain("navigator.credentials.get");
    expect(app).toContain("navigator.credentials.create");
    expect(app).toContain('/auth/passkeys/authentication/options');
    expect(app).toContain('/auth/passkeys/registration/options');
    expect(app).toContain("setInternalAuthSession");
    expect(app).not.toMatch(/localStorage\.setItem\([^\n]*(?:passkey|credential|token|password)/i);
    expect(app).not.toContain("sessionStorage.setItem");
    expect(app).not.toContain("sessionStorage.getItem");
    expect(app).toContain("sessionStorage.removeItem(LEGACY_INTERNAL_AUTH_SESSION_KEY)");
  });

  it("uses the unified Authorization Bearer header for operator boundaries and preserves DPoP header compatibility", () => {
    expect(app).toContain("headers.Authorization = `Bearer ${state.internalAuth.token}`");
    expect(app).toContain('headers["X-Internal-Authorization"] = `Bearer ${state.internalAuth.token}`');
    expect(app).toContain('cleanPath === "/logout"');
    expect(app).toContain('cleanPath.startsWith("/pipeline/operations/")');
    expect(app).toContain('cleanPath.startsWith("/catalog/")');
    expect(app).toContain('cleanPath === "/auth/passkeys/registration/verify"');
  });

  it("does not accept or persist browser-controlled API base overrides", () => {
    expect(html).toContain('meta name="daily-ev-api-base"');
    expect(app).toContain("resolveTrustedApiBase(window.location, configuredApiBase)");
    expect(app).toContain("trustedApiRequestUrl(trustedApiBase, normalizedPath)");
    expect(app).not.toContain("dashboardApiBaseOverride");
    expect(app).not.toContain('params.get("apiBase")');
    expect(app).not.toContain("API_CANDIDATES");
  });

  it("renders backend configuration values only through text nodes", () => {
    const renderTable = app.slice(
      app.indexOf("function renderTable"),
      app.indexOf("function formatDateTime"),
    );
    expect(renderTable).toContain("root.replaceChildren()");
    expect(renderTable).toContain("cell.textContent");
    expect(renderTable).toContain("preformatted.textContent");
    expect(renderTable).not.toContain("innerHTML");
  });

  it("moves loopback-IP users to the valid localhost relying-party domain", () => {
    expect(app).toContain("function passkeyCanonicalUrl");
    expect(app).toContain('target.hostname = "localhost"');
    expect(app).toContain('"Continue on localhost"');
    expect(app).toContain("window.location.assign(state.passkeyAuth.canonicalUrl)");
  });

  it("binds #passkeyEnrollmentCodeBtn only once inside bindAdminActions, never inside syncInternalAuthUi", () => {
    const syncSection = app.slice(
      app.indexOf("function syncInternalAuthUi()"),
      app.indexOf("function base64urlToBytes("),
    );
    expect(syncSection.length).toBeGreaterThan(200);
    expect(syncSection).not.toContain("passkeyEnrollmentCodeBtn");
    const bindSection = app.slice(app.indexOf("function bindAdminActions()"));
    expect(bindSection).toContain("passkeyEnrollmentCodeBtn");
  });
});
