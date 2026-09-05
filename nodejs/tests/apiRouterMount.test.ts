import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { mountApiRouterWithRootCompatibility } from "../src/routes/apiMount.js";

describe("API router compatibility mounts", () => {
  it("authenticates a prefixed request once while preserving the root route", async () => {
    const app = express();
    const router = express.Router();
    const proofUses = new Map<string, number>();

    router.use((incoming, reply, next) => {
      const proof = String(incoming.header("dpop") || "");
      const uses = (proofUses.get(proof) ?? 0) + 1;
      proofUses.set(proof, uses);
      if (uses > 1) {
        reply.status(401).json({ code: "dpop_replay" });
        return;
      }
      next();
    });
    router.get("/protected", (_incoming, reply) => reply.status(204).end());
    mountApiRouterWithRootCompatibility(app, router);

    const prefixed = await request(app).get("/api/protected").set("DPoP", "prefixed-proof");
    const missingPrefixed = await request(app).get("/api/missing").set("DPoP", "missing-proof");
    const root = await request(app).get("/protected").set("DPoP", "root-proof");

    expect(prefixed.status).toBe(204);
    expect(missingPrefixed.status).toBe(404);
    expect(root.status).toBe(204);
    expect(proofUses.get("prefixed-proof")).toBe(1);
    expect(proofUses.get("missing-proof")).toBe(1);
    expect(proofUses.get("root-proof")).toBe(1);
  });
});
