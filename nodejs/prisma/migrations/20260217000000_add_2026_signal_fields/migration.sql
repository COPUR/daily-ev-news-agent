-- Add 2026 trend/signal persistence columns to Article.
ALTER TABLE "Article" ADD COLUMN "signalsJson" TEXT;
ALTER TABLE "Article" ADD COLUMN "jargonScore" REAL;
ALTER TABLE "Article" ADD COLUMN "trendPack" TEXT;
ALTER TABLE "Article" ADD COLUMN "is2026Trend" BOOLEAN NOT NULL DEFAULT 0;

-- Add query indexes used by API filters and ranking helpers.
CREATE INDEX "Article_trendPack_idx" ON "Article"("trendPack");
CREATE INDEX "Article_is2026Trend_jargonScore_idx" ON "Article"("is2026Trend", "jargonScore");
