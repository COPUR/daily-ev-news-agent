import { describe, expect, it } from "vitest";
import {
  hasActiveInternalAuthSession,
  isInternalAuthFailure,
} from "../public/dashboard/hitlPublishingPolicy.js";

describe("dashboard HITL publishing policy", () => {
  const now = Date.parse("2026-08-09T20:00:00.000Z");

  it("requires a non-expired operator session before enabling publication", () => {
    expect(hasActiveInternalAuthSession({ token: "jwt", expiresAt: "2026-08-09T20:01:00.000Z" }, now)).toBe(true);
    expect(hasActiveInternalAuthSession({ token: "jwt", expiresAt: "2026-08-09T19:59:59.000Z" }, now)).toBe(false);
    expect(hasActiveInternalAuthSession({ token: "jwt", expiresAt: "" }, now)).toBe(false);
    expect(hasActiveInternalAuthSession({ token: "", expiresAt: "2026-08-09T20:01:00.000Z" }, now)).toBe(false);
  });

  it("recognizes structured and legacy protected-endpoint authentication failures", () => {
    expect(isInternalAuthFailure(Object.assign(new Error("request failed"), { httpStatus: 401 }))).toBe(true);
    expect(isInternalAuthFailure(new Error('401 /oauth/x/status {"code":"auth_required"}'))).toBe(true);
    expect(isInternalAuthFailure(new Error('401 /newsletter/documents/id/news/id/approve-and-post-to-x {"code":"invalid_token"}'))).toBe(true);
    expect(isInternalAuthFailure(new Error("403 forbidden"))).toBe(false);
  });
});
