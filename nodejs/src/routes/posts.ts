import { Router } from "express";
import { publishingQueryService, type PublishingQueryService } from "../services/publishing/index.js";

export interface PostsRouterDependencies {
  queryService?: Pick<PublishingQueryService, "getLatestDailyPost" | "getDailyPostByDate" | "getOverviewStats">;
}

export function createPostsRouter(dependencies: PostsRouterDependencies = {}) {
  const router = Router();
  const resolveQueryService = () => dependencies.queryService ?? publishingQueryService();

  router.get("/posts/latest", async (_, reply) => {
    const post = await resolveQueryService().getLatestDailyPost();
    if (!post) return reply.json(null);
    return reply.json(post);
  });

  router.get("/posts/:postDate", async (request, reply) => {
    const post = await resolveQueryService().getDailyPostByDate(String(request.params.postDate || ""));
    if (!post) return reply.status(404).json({ detail: "Post not found" });
    return reply.json(post);
  });

  router.get("/stats", async (_, reply) => {
    reply.json(await resolveQueryService().getOverviewStats());
  });

  return router;
}
