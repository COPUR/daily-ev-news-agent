import { describe, expect, it } from "vitest";
import { findSensitivePaths, redactSensitive } from "../src/utils/redact.js";

describe("redactSensitive", () => {
  it("redacts internal auth scrypt password hash strings", () => {
    const value = "scrypt$c2FsdA==$YmFzZTY0aGFzaA==";
    expect(redactSensitive(value)).toBe("[REDACTED]");
  });

  it("redacts runtime secret envelope payload strings", () => {
    const value = "v1.c29tZWl2.c29tZWF1dGh0YWc.c29tZWNpcGhlcnRleHQ";
    expect(redactSensitive(value)).toBe("[REDACTED]");
  });

  it("keeps common digest fingerprints visible", () => {
    const sha256 = "4f6a0afbc7f8dca386e0cfbb6ebf44d58417f6cb30a2b666f001f0f7d2f6d5b6";
    expect(redactSensitive(sha256)).toBe(sha256);
  });

  it("redacts action-time human confirmation proofs by key", () => {
    expect(redactSensitive({
      confirmation: "RUN_PIPELINE|trigger|request-1234|digest",
      confirmationPhrase: "RUN_PIPELINE|trigger|request-1234|digest",
    })).toEqual({
      confirmation: "[REDACTED]",
      confirmationPhrase: "[REDACTED]",
    });
  });

  it("redacts the dedicated internal-session authorization header", () => {
    expect(redactSensitive({
      authorization: "DPoP oauth-token",
      "x-internal-authorization": "Bearer internal-token",
    })).toEqual({
      authorization: "[REDACTED]",
      "x-internal-authorization": "[REDACTED]",
    });
  });
});

describe("findSensitivePaths", () => {
  it("detects key-based and value-based secret paths", () => {
    const payload = {
      token: "plain",
      nested: {
        passwordHash: "scrypt$c2FsdA==$YmFzZTY0aGFzaA==",
      },
      list: ["safe", "v1.c29tZWl2.c29tZWF1dGh0YWc.c29tZWNpcGhlcnRleHQ"],
    };

    const paths = findSensitivePaths(payload);
    expect(paths).toContain("$.token");
    expect(paths).toContain("$.nested.passwordHash");
    expect(paths).toContain("$.list[1]");
  });
});
