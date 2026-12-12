import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

describe("DEN-96 5-screen Turkish-first dashboard UI & route contract", () => {
  it("exposes all 5 Turkish-first workspaces and dark/light toggle in index.html without removing legacy tabs", () => {
    const html = readFileSync(new URL("../public/dashboard/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../public/dashboard/style.css", import.meta.url), "utf8");
    const appJs = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");

    const serverTs = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(serverTs).toContain("media-src 'self' blob:");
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
    expect(appJs).toContain('"/api/den/config/schema"');
    expect(appJs).toContain('"/api/vault/providers"');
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
        authorizeOperator: async () => {},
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

  it("handles default pipeline, HITL ledger roundtrip, config bounds, and MP4 streaming", async () => {
    const mediaRoot = mkdtempSync(path.join(os.tmpdir(), "den96-media-"));
    try {
      writeFileSync(path.join(mediaRoot, "ev-video-01.mp4"), Buffer.from("0000001866747970", "hex"));
      const { createDenWorkspaceRouter } = await import("../src/routes/denWorkspace.js");
      const app = express();
      app.use(express.json());
      app.use(
        "/api",
        createDenWorkspaceRouter({
          mediaVideoDir: mediaRoot,
          authorizeAdmin: async () => {},
          authorizeOperator: async () => {},
          requireStepUp: async () => true,
        })
      );

      await request(app)
        .put("/api/den/config/schema")
        .send({ min_sources: 1 })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_min_sources"));

      await request(app)
        .put("/api/den/config/schema")
        .send({ poll_hours: 999 })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_poll_hours"));

      await request(app)
        .put("/api/den/config/schema")
        .send({ voice_mode: "unknown" })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_voice_mode"));

      await request(app)
        .put("/api/den/config/schema")
        .send({
          min_sources: 3,
          poll_hours: 12,
          voice_mode: "silent",
          require_official_when_available: false,
          tr_grounding_enabled: false,
          note: "Güncel editoryal ayar",
        })
        .expect(200)
        .expect(({ body }) => {
          expect(body.min_sources).toBe(3);
          expect(body.poll_hours).toBe(12);
          expect(body.voice_mode).toBe("silent");
          expect(body.note).toBe("Güncel editoryal ayar");
        });

      await request(app)
        .get("/api/den/config/schema")
        .expect(200)
        .expect(({ body }) => {
          expect(body.min_sources).toBe(3);
          expect(body.tr_grounding_enabled).toBe(false);
        });

      await request(app)
        .put("/api/den/config/schema")
        .send({ poll_hours: true })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_poll_hours"));

      await request(app)
        .put("/api/den/config/schema")
        .send({ min_sources: 2.5 })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_min_sources"));

      const storiesRes = await request(app).get("/api/den/pipeline/stories").expect(200);
      expect(Array.isArray(storiesRes.body.stories)).toBe(true);
      expect(Array.isArray(storiesRes.body.stages)).toBe(true);

      await request(app)
        .post("/api/den/x-publishing/prepare")
        .send({ storyId: "story-bad-url", sourceUrl: "javascript:alert(1)" })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_source_url"));

      await request(app)
        .post("/api/den/x-publishing/prepare")
        .send({})
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_story_id"));

      await request(app)
        .post("/api/den/x-publishing/approve-and-post-to-x")
        .send({ storyId: "never-prepared", contentHash: "b".repeat(64) })
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("draft_not_found"));

      const preparedRes = await request(app)
        .post("/api/den/x-publishing/prepare")
        .send({
          storyId: "story-default-1",
          sourceUrl: "https://example.com/rdw-notice",
          mainPostText: "Resmi kaynak bağlantısı eklendi.",
        })
        .expect(200);
      expect(preparedRes.body.contentHash).toMatch(/^[a-f0-9]{64}$/);

      await request(app)
        .post("/api/den/x-publishing/approve-and-post-to-x")
        .send({ storyId: "story-default-1", contentHash: "c".repeat(64) })
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("content_hash_mismatch"));

      await request(app)
        .post("/api/den/x-publishing/approve-and-post-to-x")
        .send({ storyId: "story-default-1", contentHash: "short-hash" })
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe("invalid_approval_payload"));

      const publishRes = await request(app)
        .post("/api/den/x-publishing/approve-and-post-to-x")
        .send({ storyId: "story-default-1", contentHash: preparedRes.body.contentHash })
        .expect(200);
      expect(publishRes.body.status).toBe("dry_run_completed");

      const repeatRes = await request(app)
        .post("/api/den/x-publishing/approve-and-post-to-x")
        .send({ storyId: "story-default-1", contentHash: preparedRes.body.contentHash })
        .expect(200);
      expect(repeatRes.body.publishedId).toBe(publishRes.body.publishedId);

      const publishedRes = await request(app).get("/api/den/published").expect(200);
      expect(publishedRes.body.items.length).toBe(1);
      expect(publishedRes.body.items[0].title).toBe("story-default-1");
      expect(publishedRes.body.items[0].replyUrl).toBe("https://example.com/rdw-notice");
      expect(publishedRes.body.items[0].contentHash).toBe(preparedRes.body.contentHash);

      await request(app)
        .get("/api/media/video/ev-video-01")
        .expect(200)
        .expect("Content-Type", /video\/mp4/);

      await request(app)
        .get("/api/media/video/nonexistent-asset")
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("media_asset_not_found"));
    } finally {
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });
});
