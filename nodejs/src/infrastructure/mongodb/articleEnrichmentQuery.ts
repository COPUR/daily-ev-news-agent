export function pendingArticleEnrichmentFilter(scope: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...scope,
    $or: [
      { fullText: null },
      { extractedFacts: null },
    ],
  };
}
