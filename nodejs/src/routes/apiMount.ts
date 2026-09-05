import type { Application, Router } from "express";

/**
 * Mount the prefixed API first so an /api request cannot traverse the root
 * compatibility router before reaching its actual route. This is especially
 * important for one-use DPoP proofs, which must be verified exactly once.
 */
export function mountApiRouterWithRootCompatibility(app: Application, apiRouter: Router): void {
  app.use("/api", apiRouter);
  app.use((request, reply, next) => {
    const pathName = String(request.path || "/").toLowerCase();
    if (pathName === "/api" || pathName.startsWith("/api/")) {
      next();
      return;
    }
    apiRouter(request, reply, next);
  });
}
