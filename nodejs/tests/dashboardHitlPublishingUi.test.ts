import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const app = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
const css = fs.readFileSync(path.resolve("public/dashboard/style.css"), "utf8");

describe("dashboard HITL X publishing desk", () => {
  it("prepares and displays an exact Turkish draft before the separate publish action", () => {
    expect(app).toContain("HITL X Publishing");
    expect(app).toContain("X taslağını hazırla");
    expect(app).toContain("Bu metni onayla ve X'te yayınla");
    expect(app).toContain("data-hitl-prepare-x");
    expect(app).toContain("data-hitl-publish-x");
    expect(app).toContain("/prepare-x-post");
    expect(app).toContain("/approve-and-post-to-x");
    expect(app).toContain("buildHitlPublishConfirmation");
    expect(app).toContain("contentHash");
    expect(app).toContain("rewrittenText");
    expect(app).toContain("pending_approval");
    expect(app).not.toContain("Onaylanıyor ve Yayınlanıyor");
    expect(app).toContain('cleanPath.endsWith("/prepare-x-post")');
  });

  it("shows managed-account readiness and blocks unsafe delivery states", () => {
    expect(app).toContain("@steerf0cus");
    expect(app).toContain('fetchJson("/oauth/x/status"');
    expect(app).toContain('["posting", "posted", "uncertain"]');
    expect(app).toContain("syncHitlPublishControls");
    expect(css).toContain(".nl-hitl-desk");
    expect(css).toContain(".nl-hitl-publish");
  });

  it("keeps publishing locked while offering inline passkey authentication", () => {
    expect(app).toContain("Passkey ile kilidi aç");
    expect(app).toContain("nlHitlUnlockPasskey");
    expect(app).toContain("await loginWithPasskey()");
    expect(app).toContain("authRequired");
    expect(app).toContain("unlockButton.hidden = !authRequired");
    expect(app).toContain('cleanPath.endsWith("/approve-and-post-to-x")');
    expect(app).toContain("hasActiveInternalAuthSession(state.internalAuth)");
    expect(app).toContain("isInternalAuthFailure(error)");
    expect(app).toContain("Yayın otomatik olarak yeniden denenmedi");
    expect(app).not.toMatch(/loginWithPasskey\(\)[\s\S]{0,800}approve-and-post-to-x/);
    expect(css).toContain(".nl-hitl-actions");
  });
});
