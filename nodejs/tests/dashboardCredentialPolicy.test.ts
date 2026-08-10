import { describe, expect, it } from "vitest";

import { validateXOAuthClientIdDraft } from "../public/dashboard/credentialPolicies.js";

describe("dashboard X OAuth client ID policy", () => {
  it("accepts a bounded visible-ASCII client ID and trims copy whitespace", () => {
    expect(validateXOAuthClientIdDraft("  ZEx-123_ABC:client  ")).toEqual({
      valid: true,
      normalized: "ZEx-123_ABC:client",
      invalidPositions: [],
      message: "Client ID format is ready to save.",
    });
  });

  it("reports Unicode homoglyph positions without rewriting the identifier", () => {
    const malformed = "ZE\u0445qdjV\u0445eGgw";
    const result = validateXOAuthClientIdDraft(malformed);

    expect(result.valid).toBe(false);
    expect(result.normalized).toBe(malformed);
    expect(result.invalidPositions).toEqual([3, 8]);
    expect(result.message).toContain("2 non-ASCII characters at positions 3, 8");
    expect(result.message).toContain("Automatic replacement is disabled");
  });

  it("rejects empty, overlong, and embedded-whitespace identifiers", () => {
    expect(validateXOAuthClientIdDraft(" ").valid).toBe(false);
    expect(validateXOAuthClientIdDraft("x".repeat(513)).valid).toBe(false);
    expect(validateXOAuthClientIdDraft("client id").invalidPositions).toEqual([7]);
  });
});
