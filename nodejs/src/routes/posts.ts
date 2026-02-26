import { Router } from "express";
import { ArticleStatus } from "@prisma/client";
import { prisma } from "../db/client.js";
import { parseJson } from "./http.js";

export function createPostsRouter() {
  const router = Router();

  router.get("/posts/latest", async (_, reply) => {
    const post = await prisma.dailyPost.findFirst({ orderBy: { postDate: "desc" } });
    if (!post) return reply.json(null);

    const items = await prisma.dailyPostItem.findMany({ where: { postId: post.id }, orderBy: { position: "asc" } });
    reply.json({
      ...post,
      metadataJson: parseJson(post.metadataJson, {}),
      items,
    });
  });

  router.get("/posts/:postDate", async (request, reply) => {
    const post = await prisma.dailyPost.findUnique({ where: { postDate: request.params.postDate } });
    if (!post) return reply.status(404).json({ detail: "Post not found" });

    const items = await prisma.dailyPostItem.findMany({ where: { postId: post.id }, orderBy: { position: "asc" } });
    reply.json({
      ...post,
      metadataJson: parseJson(post.metadataJson, {}),
      items,
    });
  });

  router.get("/stats", async (_, reply) => {
    const [sources, articles, runs, duplicates] = await Promise.all([
      prisma.source.count(),
      prisma.article.count(),
      prisma.pipelineRun.count(),
      prisma.article.count({ where: { status: ArticleStatus.duplicate } }),
    ]);
    reply.json({ sources, articles, runs, duplicates });
  });

  return router;
}
