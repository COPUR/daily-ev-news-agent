import { describe, expect, it } from "vitest";
import { XApiV2RequestError, buildXApiV2Request } from "../src/services/xApiV2.js";

describe("X API v2 request builder", () => {
  it("creates a credential-free create-post request and manual composer URL", () => {
    const result = buildXApiV2Request({
      operation: "create_post",
      text: "New EV charging data is available.",
      replySettings: "following",
      madeWithAi: true,
    });

    expect(result).toMatchObject({
      method: "POST",
      url: "https://api.x.com/2/tweets",
      headers: {
        Authorization: "Bearer $X_USER_ACCESS_TOKEN",
        "Content-Type": "application/json",
      },
      body: {
        text: "New EV charging data is available.",
        reply_settings: "following",
        made_with_ai: true,
      },
    });
    expect(result.curl).toContain("Authorization: Bearer $X_USER_ACCESS_TOKEN");
    expect(result.curl).not.toContain("TWITTER_USER_ACCESS_TOKEN=");
    expect(result.manualComposerUrl).toBe("https://x.com/intent/post?text=New%20EV%20charging%20data%20is%20available.");
  });

  it("builds constrained read and delete requests", () => {
    const read = buildXApiV2Request({
      operation: "get_user_posts",
      userId: "1234567890",
      maxResults: 25,
      fields: "id,text,created_at,public_metrics",
    });
    const remove = buildXApiV2Request({ operation: "delete_post", postId: "9876543210" });

    expect(read.method).toBe("GET");
    expect(read.url).toContain("/2/users/1234567890/tweets?");
    expect(read.url).toContain("max_results=25");
    expect(read.url).toContain("tweet.fields=id%2Ctext%2Ccreated_at%2Cpublic_metrics");
    expect(remove).toMatchObject({ method: "DELETE", url: "https://api.x.com/2/tweets/9876543210", manualComposerUrl: null });
  });

  it("rejects invalid IDs, unsupported fields, conflicting post references, and excess text", () => {
    expect(() => buildXApiV2Request({ operation: "get_post", postId: "not-an-id" })).toThrow(XApiV2RequestError);
    expect(() => buildXApiV2Request({ operation: "get_post", postId: "123", fields: "id,password" })).toThrow(XApiV2RequestError);
    expect(() => buildXApiV2Request({
      operation: "create_post",
      text: "Draft",
      replyToPostId: "123",
      quotePostId: "456",
    })).toThrow(XApiV2RequestError);
    expect(buildXApiV2Request({ operation: "create_post", text: "x".repeat(1200) }).body)
      .toEqual({ text: "x".repeat(1200) });
    expect(() => buildXApiV2Request({ operation: "create_post", text: "x".repeat(1201) })).toThrow(XApiV2RequestError);
  });
});
