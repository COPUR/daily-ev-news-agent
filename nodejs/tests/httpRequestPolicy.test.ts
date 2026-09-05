import { describe, expect, it } from "vitest";
import {
  boundedHttpRequestId,
  isRoutineHealthProbePath,
  requiresNoStoreResponse,
  summarizeHttpRequestBodyForLog,
} from "../src/security/httpRequestPolicy.js";

describe("HTTP response and request-log policy", () => {
  it.each([
    "/authenticate",
    "/api/authenticate",
    "/auth/passkeys/authentication/verify",
    "/api/auth/passkeys/authentication/verify",
    "/system/secrets/SERPER_API_KEY",
    "/api/system/secrets/SERPER_API_KEY",
    "/system/config",
    "/api/system/config",
    "/AUTH/PASSKEYS/AUTHENTICATION/VERIFY/",
    "/API/AUTH/PASSKEYS/AUTHENTICATION/VERIFY///?ignored=true",
    "/SYSTEM/SECRETS/SERPER_API_KEY/",
    "/Api/System/Config/",
    "/system/logs/recent",
    "/API/SYSTEM/LOGS/RECENT///",
    "/SYSTEM/METRICS/",
    "/api/system/recovery///",
    "/pipeline/runs/run-1/trace",
    "/api/pipeline/runs/run-1/output/",
    "/local-llm/runs/run-1",
    "/API/LOCAL-LLM/SESSIONS/session-1///",
    "/Api/Local-LLM/Prompt///",
  ])("marks credential/admin response %s as no-store", (path) => {
    expect(requiresNoStoreResponse(path)).toBe(true);
  });

  it("suppresses sensitive body values for mixed-case and trailing-slash compatibility paths", () => {
    const secret = "mixed-case route secret";
    for (const path of [
      "/AUTH/PASSKEYS/REGISTRATION/VERIFY/",
      "/API/SYSTEM/SECRETS/SERPER_API_KEY///",
      "/Api/System/Config/?view=full",
      "/OAUTH/X/CALLBACK/",
    ]) {
      const logged = summarizeHttpRequestBodyForLog(path, { value: secret });
      expect(logged).toBe("[REDACTED]");
      expect(JSON.stringify(logged)).not.toContain(secret);
    }
  });

  it("suppresses a non-token-looking secret value on root and compatibility paths", () => {
    const secret = "correct horse battery staple";
    for (const path of ["/system/secrets/SERPER_API_KEY", "/api/system/secrets/SERPER_API_KEY"]) {
      const logged = summarizeHttpRequestBodyForLog(path, { value: secret });
      expect(logged).toBe("[REDACTED]");
      expect(JSON.stringify(logged)).not.toContain(secret);
    }
  });

  it("records only body shape for ordinary routes", () => {
    const logged = summarizeHttpRequestBodyForLog("/api/articles", {
      title: "private draft title",
      content: "private draft body",
    });
    expect(logged).toEqual({
      kind: "object",
      fieldCount: 2,
      fields: ["title", "content"],
      truncated: false,
    });
    expect(JSON.stringify(logged)).not.toContain("private draft");
  });

  it("accepts only bounded ASCII request IDs and recognizes routine probe paths", () => {
    expect(boundedHttpRequestId("trace-01:edge", () => "generated")).toBe("trace-01:edge");
    expect(boundedHttpRequestId("bad\r\nheader", () => "generated")).toBe("generated");
    expect(boundedHttpRequestId("x".repeat(129), () => "generated")).toBe("generated");
    expect(boundedHttpRequestId(["one", "two"], () => "generated")).toBe("generated");
    expect(isRoutineHealthProbePath("/API/HEALTH///")).toBe(true);
    expect(isRoutineHealthProbePath("/ready")).toBe(true);
    expect(isRoutineHealthProbePath("/health/verbose")).toBe(false);
  });
});
