import { describe, expect, it } from "vitest";
import { LlmHttpInvocationGuard } from "../src/security/llmInvocationGuard.js";

describe("LLM HTTP invocation guard", () => {
  it("isolates per-principal concurrency and releases capacity", async () => {
    const guard = new LlmHttpInvocationGuard(() => 1_000, 10, 60_000, 1, 2, 10);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const first = guard.run("principal-a", async () => pending);

    await expect(guard.run("principal-a", async () => undefined)).rejects.toMatchObject({
      statusCode: 429,
      code: "llm_principal_concurrency_exhausted",
    });
    await expect(guard.run("principal-b", async () => "ok")).resolves.toBe("ok");
    release();
    await first;
    await expect(guard.run("principal-a", async () => "released")).resolves.toBe("released");
  });

  it("rate limits one principal without denying an existing different principal", async () => {
    const guard = new LlmHttpInvocationGuard(() => 1_000, 1, 60_000, 1, 2, 10);
    await guard.run("principal-a", async () => undefined);

    await expect(guard.run("principal-a", async () => undefined)).rejects.toMatchObject({
      statusCode: 429,
      code: "llm_rate_limited",
    });
    await expect(guard.run("principal-b", async () => "ok")).resolves.toBe("ok");
  });

  it("fails closed at principal capacity without evicting live rate state", async () => {
    const guard = new LlmHttpInvocationGuard(() => 1_000, 1, 60_000, 1, 2, 2);
    await guard.run("principal-a", async () => undefined);
    await guard.run("principal-b", async () => undefined);

    await expect(guard.run("principal-c", async () => undefined)).rejects.toMatchObject({
      statusCode: 503,
      code: "llm_principal_capacity_exhausted",
    });
    await expect(guard.run("principal-a", async () => undefined)).rejects.toMatchObject({
      code: "llm_rate_limited",
    });
  });

  it("releases capacity when the provider throws", async () => {
    const guard = new LlmHttpInvocationGuard(() => 1_000, 10, 60_000, 1, 1, 10);
    await expect(guard.run("principal-a", async () => { throw new Error("provider failed"); }))
      .rejects.toThrow("provider failed");
    await expect(guard.run("principal-b", async () => "ok")).resolves.toBe("ok");
  });
});
