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
  });

  it("moves loopback-IP users to the valid localhost relying-party domain", () => {
    expect(app).toContain("function passkeyCanonicalUrl");
    expect(app).toContain('target.hostname = "localhost"');
    expect(app).toContain('"Continue on localhost"');
    expect(app).toContain("window.location.assign(state.passkeyAuth.canonicalUrl)");
  });
});
