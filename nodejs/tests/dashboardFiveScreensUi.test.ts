import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

describe("DEN-96 5-screen Turkish-first dashboard UI & route contract", () => {
  it("exposes all 5 Turkish-first workspaces and dark/light toggle in index.html without removing legacy tabs", () => {
    const html = readFileSync(new URL("../public/dashboard/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../public/dashboard/style.css", import.meta.url), "utf8");
    const appJs = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");

    expect(html).toContain('class="workspace-tablist" role="tablist"');
    for (const label of ["Yapılandırma", "Haber Hattı", "Onay ve Yayın", "Yayınlananlar", "Kasa"]) {
      expect(html).toContain(label);
    }
    for (const id of [
      "ws-tab-config",
      "ws-tab-pipeline",
      "ws-tab-hitl",
      "ws-tab-published",
      "ws-tab-vault",
      "ws-panel-config",
      "ws-panel-pipeline",
      "ws-panel-hitl",
      "ws-panel-published",
      "ws-panel-vault",
      "themeToggleBtn",
      "wsCfgCustomNote",
      "wsCfgSaveBtn",
      "wsCfgStatus",
      "wsPipelineStepper",
      "wsPipelineStoryList",
      "wsPipelineVideoPlayer",
      "wsHitlPrepareBtn",
      "wsHitlApprovePublishBtn",
      "wsHitlContentHash",
      "wsPublishedList",
      "wsSpendTestValue",
      "wsSpendTotalValue",
      "wsVaultStepUpBtn",
      "wsVaultStepUpCountdown",
      "wsVaultXConnectBtn",
      "wsVaultXStatusBadge",
      "wsVaultOAuth1Banner",
      "wsVaultStubGrid",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain(".workspace-tablist");
    expect(appJs).toContain("bindWorkspaceNavigation");
    expect(appJs).toContain('"/den/config/schema"');
    expect(appJs).toContain('"/vault/providers"');
  });

  it("createDenWorkspaceRouter rejects secret-like config, enforces passkey step-up on publish, and blocks CWE-22 video traversal", async () => {
    const { createDenWorkspaceRouter } = await import("../src/routes/denWorkspace.js");
    const prepareFn = vi.fn(async (storyId: string) => ({
      storyId,
      status: "pending_approval" as const,
      contentHash: "a".repeat(64),
      mainPostText: "Tesla Avrupa test programi",
      pollOptions: ["Secenek 1", "Secenek 2"],
      replyText: "Kaynak:",
      sourceUrl: "https://example.org/story",
      mode: "dry-run" as const,
    }));
    const approveFn = vi.fn(async () => ({
      status: "dry_run_completed" as const,
      mode: "dry-run" as const,
      publishedId: "pub_1",
      contentHash: "a".repeat(64),
    }));

    let passkeyFresh = false;
    const app = express();
    app.use(express.json());
    app.use(
      "/api",
      createDenWorkspaceRouter({
        authorizeAdmin: async () => {},
        requireStepUp: async () => passkeyFresh,
        prepareDraft: prepareFn,
        approveAndPostDraft: approveFn,
      }),
    );

    const cfgRes = await request(app).get("/api/den/config/schema").expect(200);
    expect(cfgRes.body.publisher_mode).toBe("dry-run");
    expect(cfgRes.body.min_sources).toBeGreaterThanOrEqual(2);

    await request(app)
      .put("/api/den/config/schema")
      .send({ note: "sk-live-secret-1234567890" })
      .expect(400)
      .expect(({ body }) => {
        expect(body.code).toBe("secret_rejected");
      });

    await request(app)
      .put("/api/den/config/schema")
      .send({ note: "Editoryal denetim notu", min_sources: 3, voice_mode: "tts" })
      .expect(200)
      .expect(({ body }) => {
        expect(body.min_sources).toBe(3);
      });

    const pipeRes = await request(app).get("/api/den/pipeline/stories").expect(200);
    expect(Array.isArray(pipeRes.body.stages)).toBe(true);
    expect(pipeRes.body.stages).toHaveLength(6);

    await request(app).post("/api/den/x-publishing/prepare").send({ storyId: "s1" }).expect(200);
    expect(prepareFn).toHaveBeenCalledTimes(1);
    expect(approveFn).not.toHaveBeenCalled();

    await request(app)
      .post("/api/den/x-publishing/approve-and-post-to-x")
      .send({ storyId: "s1", contentHash: "a".repeat(64) })
      .expect(403)
      .expect(({ body }) => {
        expect(body.code).toBe("passkey_stepup_required");
      });

    passkeyFresh = true;
    await request(app)
      .post("/api/den/x-publishing/approve-and-post-to-x")
      .send({ storyId: "s1", contentHash: "a".repeat(64) })
      .expect(200);
    expect(approveFn).toHaveBeenCalledTimes(1);

    await request(app).get("/api/den/published").expect(200);
    await request(app).get("/api/media/video/..%2Fetc%2Fpasswd").expect(400);
  });
});
