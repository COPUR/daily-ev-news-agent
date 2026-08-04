CREATE TABLE "posted_news" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dedupeKey" TEXT NOT NULL,
    "newsletterDocumentId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "articleId" INTEGER NOT NULL,
    "language" TEXT NOT NULL,
    "sourceTitle" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "rewrittenText" TEXT NOT NULL,
    "mediaUrl" TEXT,
    "contentHash" TEXT NOT NULL,
    "agentProvider" TEXT NOT NULL,
    "agentModel" TEXT NOT NULL,
    "agentMode" TEXT NOT NULL,
    "agentAuditJson" TEXT,
    "status" TEXT NOT NULL DEFAULT 'posting',
    "xPostId" TEXT,
    "xPostUrl" TEXT,
    "postedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "posted_news_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "posted_news_dedupeKey_key" ON "posted_news"("dedupeKey");
CREATE UNIQUE INDEX "posted_news_xPostId_key" ON "posted_news"("xPostId");
CREATE INDEX "posted_news_newsletterDocumentId_collectionId_idx" ON "posted_news"("newsletterDocumentId", "collectionId");
CREATE INDEX "posted_news_articleId_idx" ON "posted_news"("articleId");
CREATE INDEX "posted_news_status_createdAt_idx" ON "posted_news"("status", "createdAt");
