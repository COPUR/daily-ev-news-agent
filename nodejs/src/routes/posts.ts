import { Router } from "express";
import { ArticleStatus } from "../domain/persistence.js";
import { ArticleModel, DailyPostModel, PipelineRunModel, SourceModel } from "../infrastructure/mongodb/models.js";

export function createPostsRouter() {
  const router = Router();

  router.get("/posts/latest", async (_, reply) => {
    const post = await DailyPostModel.findOne({}).sort({ postDate: -1 }).lean();
    if (!post) return reply.json(null);

    reply.json({ ...post, id: String(post._id), _id: undefined, items: [...((post as any).items || [])].sort((a, b) => a.position - b.position) });
  });

  router.get("/posts/:postDate", async (request, reply) => {
    const post = await DailyPostModel.findOne({ postDate: request.params.postDate }).lean();
    if (!post) return reply.status(404).json({ detail: "Post not found" });

    reply.json({ ...post, id: String(post._id), _id: undefined, items: [...((post as any).items || [])].sort((a, b) => a.position - b.position) });
  });

  router.get("/stats", async (_, reply) => {
    const [sources, articles, runs, duplicates] = await Promise.all([
      SourceModel.countDocuments(),
      ArticleModel.countDocuments(),
      PipelineRunModel.countDocuments(),
      ArticleModel.countDocuments({ status: ArticleStatus.duplicate }),
    ]);
    reply.json({ sources, articles, runs, duplicates });
  });

  return router;
}
