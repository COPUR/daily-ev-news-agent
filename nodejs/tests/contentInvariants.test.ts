import { ArticleStatus } from "../src/domain/persistence.js";
import { describe, expect, it } from "vitest";
import {
  ContentInvariantError,
  allowedStatusTransitions,
  assertArticleStatusTransition,
  validateArticleStatusTransition,
  validateNormalizationRawItem,
} from "../src/services/content/invariants.js";

describe("content invariants", () => {
  const oid = (value: number) => value.toString(16).padStart(24, "0");
  it("allows expected status transitions", () => {
    expect(allowedStatusTransitions(ArticleStatus.new).has(ArticleStatus.selected)).toBe(true);
    expect(allowedStatusTransitions(ArticleStatus.duplicate).has(ArticleStatus.new)).toBe(true);
    expect(allowedStatusTransitions(ArticleStatus.ignored).has(ArticleStatus.new)).toBe(true);
  });

  it("rejects invalid ignored -> selected transition", () => {
    const violations = validateArticleStatusTransition({
      from: ArticleStatus.ignored,
      to: ArticleStatus.selected,
      articleId: oid(91),
      reason: "manual",
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].code).toBe("invalid_article_status_transition");

    expect(() => {
      assertArticleStatusTransition({
        from: ArticleStatus.ignored,
        to: ArticleStatus.selected,
        articleId: oid(91),
        reason: "manual",
      });
    }).toThrowError(ContentInvariantError);
  });

  it("validates required raw-item normalization fields", () => {
    const violations = validateNormalizationRawItem({
      rawItemId: "invalid",
      sourceId: "invalid",
      title: " ",
      url: "",
      normalizedUrl: "",
      publishedAt: null,
    });
    expect(violations.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "raw_item_id_invalid",
        "raw_item_source_invalid",
        "raw_item_title_missing",
        "raw_item_url_missing",
        "raw_item_normalized_url_missing",
        "raw_item_published_at_missing",
      ]),
    );
  });
});
