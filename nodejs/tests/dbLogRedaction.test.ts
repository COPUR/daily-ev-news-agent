import { describe, expect, it } from "vitest";
import { sanitizePrismaParamsForLog } from "../src/utils/dbLogRedaction.js";

describe("sanitizePrismaParamsForLog", () => {
  it("redacts key-value array params when key indicates sensitive value", () => {
    const raw = JSON.stringify([
      "INTERNAL_AUTH_PASSWORD_HASH",
      "short-but-secret",
      "INTERNAL_AUTH_JWT_SECRET",
      "jwt-secret-value",
      "normal",
      "safe-value",
    ]);

    const parsed = JSON.parse(sanitizePrismaParamsForLog(raw)) as unknown[];
    expect(parsed[1]).toBe("[REDACTED]");
    expect(parsed[3]).toBe("[REDACTED]");
    expect(parsed[5]).toBe("safe-value");
  });

  it("redacts sensitive object keys and secret-like values", () => {
    const raw = JSON.stringify({
      encryptedValue: "v1.c29tZWl2.c29tZWF1dGh0YWc.c29tZWNpcGhlcnRleHQ",
      nested: {
        password: "ChangeMe!123",
      },
      nonSensitive: "ok",
    });

    const parsed = JSON.parse(sanitizePrismaParamsForLog(raw)) as Record<string, unknown>;
    expect(parsed.encryptedValue).toBe("[REDACTED]");
    expect((parsed.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect(parsed.nonSensitive).toBe("ok");
  });

  it("redacts non-json raw params when they match secret patterns", () => {
    const raw = "scrypt$c2FsdA==$YmFzZTY0aGFzaA==";
    expect(sanitizePrismaParamsForLog(raw)).toBe("[REDACTED]");
  });
});
