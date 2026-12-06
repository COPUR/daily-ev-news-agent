import { Router, type Request } from "express";
import { newsletterService } from "../services/newsletter/index.js";
import { newsPublishingService } from "../services/newsPublishing/index.js";
import { sendError } from "./http.js";

function parseSortDir(value: unknown): "asc" | "desc" {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(
  value: unknown,
  allowed: Set<string>,
  fallback: "updated_at" | "post_date" | "created_at",
): "updated_at" | "post_date" | "created_at" {
  const raw = String(value ?? "").trim();
  if (!raw || !allowed.has(raw)) return fallback;
  return raw as "updated_at" | "post_date" | "created_at";
}

export type NewsletterRouterDependencies = {
  markSourcesFetchedForRun: (runId: string, reason: string) => Promise<unknown>;
  authorizeHitlPublish: (request: Request) => Promise<void>;
  authorizeOperatorAccess?: (request: Request) => Promise<{ username: string; role: string }>;
  authorizeOwnerAccess?: (request: Request) => Promise<{ username: string; role: string }>;
};

export function createNewsletterRouter(dependencies: NewsletterRouterDependencies) {
  const router = Router();

  router.get("/newsletter/documents/latest", async (_request, reply) => {
    reply.json(await newsletterService().latestDocument());
  });

  router.get("/newsletter/documents/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 20), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const status = request.query.status ? String(request.query.status) : undefined;
    const language = request.query.language ? String(request.query.language).trim().toLowerCase() : "";
    const sortBy = parseSortBy(request.query.sortBy, new Set(["updated_at", "post_date", "created_at"]), "updated_at");
    const sortDir = parseSortDir(request.query.sortDir);

    if (!language) {
      const { items, total } = await newsletterService().listDocuments(status, limit, offset, sortBy, sortDir);
      return reply.json({ items, total, limit, offset, sortBy, sortDir, hasMore: offset + items.length < total });
    }

    const { items } = await newsletterService().listDocuments(status, 5000, 0, sortBy, sortDir);
    const filtered = items.filter((doc) => {
      const collections = (doc.newsletter?.news_collections || []) as any[];
      return collections.some((col) => (col?.language_variants || []).some((v: any) => String(v?.language || "").toLowerCase() === language));
    });
    const paged = filtered.slice(offset, offset + limit);
    return reply.json({
      items: paged,
      total: filtered.length,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + paged.length < filtered.length,
    });
  });

  router.get("/newsletter/documents/:documentId", async (request, reply) => {
    const doc = await newsletterService().getDocument(request.params.documentId);
    if (!doc) return reply.status(404).json({ detail: "Newsletter document not found" });
    reply.json(doc);
  });

  router.get("/newsletter/news/:articleId/x-publishing-context", async (request, reply) => {
    try {
      const language = String(request.query.language || "tr");
      const context = await newsletterService().findPublishingContextForArticle(
        String(request.params.articleId || ""),
        language,
      );
      reply.json({ context });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/newsletter/documents/:documentId/versions", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 20), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortDir = parseSortDir(request.query.sortDir);
      const { items, total } = await newsletterService().listVersions({
        documentId: request.params.documentId,
        collectionId: request.query.collectionId ? String(request.query.collectionId) : undefined,
        language: request.query.language ? String(request.query.language) : undefined,
        limit,
        offset,
        sortDir,
      });
      reply.json({ items, total, limit, offset, sortDir, hasMore: offset + items.length < total });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/save-draft", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterService().saveDraft({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        language: body.language,
        headline: body.headline,
        contentMarkdown: body.contentMarkdown,
        contentText: body.contentText,
        tone: body.tone,
        contextLevel: body.contextLevel,
        note: body.note,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/refine", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterService().refineWithChatbot({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        sourceLanguage: body.sourceLanguage,
        targetLanguage: body.targetLanguage,
        tone: body.tone,
        contextLevel: body.contextLevel,
        userInstruction: body.userInstruction,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/approve-convert-tr", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const result = await newsletterService().approveConvertToTurkish({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        tone: body.tone,
        contextLevel: body.contextLevel,
        userInstruction: body.userInstruction,
        sourceLanguage: body.sourceLanguage,
        articleLimit: body.articleLimit ?? body.maxArticles,
        note: "approve_convert_tr",
        onRunCompleted: async (runId: string) => {
          await dependencies.markSourcesFetchedForRun(runId, "approve_convert_tr");
        },
      });

      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/authorize", async (request, reply) => {
    try {
      const body = request.body as any;
      const doc = await newsletterService().authorize(
        request.params.documentId,
        body?.note,
        body?.collectionId || body?.language
          ? {
            collectionId: body?.collectionId ? String(body.collectionId) : undefined,
            language: body?.language ? String(body.language) : undefined,
          }
          : undefined,
      );

      const runId = String((doc as any).pipeline_run_id || "").trim();
      if (runId) {
        await dependencies.markSourcesFetchedForRun(runId, "authorize");
      }

      reply.json(doc);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/post-to-x", async (request, reply) => {
    try {
      if (dependencies.authorizeOperatorAccess) {
        await dependencies.authorizeOperatorAccess(request);
      }
      reply.status(409).json({
        code: "hitl_draft_required",
        detail: "Bulk newsletter X publishing is disabled; prepare and approve each Turkish news post separately.",
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/news/:articleId/approval", async (request, reply) => {
    try {
      const ownerAuth = dependencies.authorizeOwnerAccess
        ? await dependencies.authorizeOwnerAccess(request)
        : null;
      const body = (request.body ?? {}) as any;
      if (typeof body.approved !== "boolean") {
        return reply.status(400).json({ detail: "approved must be a boolean" });
      }
      reply.json(await newsletterService().approveNewsItem({
        documentId: request.params.documentId,
        collectionId: String(body.collectionId || ""),
        articleId: String(request.params.articleId),
        approved: body.approved,
        actor: ownerAuth?.username || request.oauth?.subject || "local-operator",
        note: body.note ? String(body.note) : null,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/news/:articleId/post-to-x", async (request, reply) => {
    try {
      if (dependencies.authorizeOperatorAccess) {
        await dependencies.authorizeOperatorAccess(request);
      }
      reply.status(409).json({
        code: "hitl_draft_required",
        detail: "Direct X publishing is disabled; call prepare-x-post and then approve-and-post-to-x.",
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/news/:articleId/approve-and-post-to-x", async (request, reply) => {
    try {
      const ownerAuth = dependencies.authorizeOwnerAccess
        ? await dependencies.authorizeOwnerAccess(request)
        : (await dependencies.authorizeHitlPublish(request), null);
      const body = (request.body ?? {}) as any;
      reply.json(await newsPublishingService().approveAndPublishNews({
        documentId: request.params.documentId,
        collectionId: String(body.collectionId || ""),
        articleId: String(request.params.articleId),
        language: String(body.language || "tr"),
        actor: ownerAuth?.username || request.oauth?.subject || "local-operator",
        postedNewsId: String(body.postedNewsId || ""),
        confirmation: String(body.confirmation || ""),
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/news/:articleId/prepare-x-post", async (request, reply) => {
    try {
      if (dependencies.authorizeOperatorAccess) {
        await dependencies.authorizeOperatorAccess(request);
      } else {
        await dependencies.authorizeHitlPublish(request);
      }
      const body = (request.body ?? {}) as any;
      reply.json(await newsPublishingService().prepareNewsForApproval({
        documentId: request.params.documentId,
        collectionId: String(body.collectionId || ""),
        articleId: String(request.params.articleId),
        language: String(body.language || "tr"),
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/posted-news/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const result = await newsPublishingService().listPostedNews({
        documentId: request.query.documentId ? String(request.query.documentId) : undefined,
        collectionId: request.query.collectionId ? String(request.query.collectionId) : undefined,
        status: request.query.status ? String(request.query.status) : undefined,
        limit,
        offset,
      });
      reply.json({ ...result, limit, offset, hasMore: offset + result.items.length < result.total });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/manual-posted", async (request, reply) => {
    try {
      reply.json(await newsletterService().markManualPosted(request.params.documentId, (request.body as any)?.note));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/delete", async (request, reply) => {
    try {
      reply.json(await newsletterService().markDeleted(request.params.documentId, (request.body as any)?.note));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/rollback", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterService().rollbackToVersion({
        documentId: request.params.documentId,
        versionId: body.versionId,
        note: body.note,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
