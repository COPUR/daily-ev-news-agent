import { beforeEach, describe, expect, it, vi } from "vitest";

const { oauthServiceFactory } = vi.hoisted(() => ({ oauthServiceFactory: vi.fn() }));

vi.mock("../src/services/xOAuth/index.js", () => ({
  xOAuthService: oauthServiceFactory,
  XOAuthError: class XOAuthError extends Error {
    constructor(
      message: string,
      public readonly code: string,
      public readonly statusCode = 400,
      public readonly outcome: "failed" | "uncertain" = "failed",
    ) {
      super(message);
    }
  },
}));

import { postToX, XPublishError } from "../src/services/xPublisher.js";

describe("X publisher OAuth2 adapter selection", () => {
  beforeEach(() => oauthServiceFactory.mockReset());

  it("publishes through the connected PKCE account before legacy credentials", async () => {
    const publish = vi.fn(async () => ({
      tweetId: "x-42",
      url: "https://x.com/ev_news_editorial/status/x-42",
      postedAt: "2026-08-08T18:00:00.000Z",
    }));
    oauthServiceFactory.mockReturnValue({ publish });

    await expect(postToX("insan onayli haber")).resolves.toEqual(expect.objectContaining({ tweetId: "x-42" }));
    expect(publish).toHaveBeenCalledWith("insan onayli haber");
  });

  it("preserves uncertain delivery classification from OAuth publishing", async () => {
    oauthServiceFactory.mockReturnValue({
      publish: vi.fn(async () => {
        throw new XPublishError("dispatch ambiguous", "uncertain");
      }),
    });

    await expect(postToX("insan onayli haber"))
      .rejects.toSatisfy((error: unknown) => error instanceof XPublishError && error.outcome === "uncertain");
  });
});
