export interface RunPublishingInput {
  runId: string;
  forcePost: boolean;
  lookbackDays: number;
  dailyItemsMin: number;
  dailyItemsMax: number;
  dailyItemsTarget: number;
  outputLanguage?: "en" | "tr";
  now?: Date;
}

export interface RunPublishingResult {
  selectedCount: number;
  selectedArticleIds: number[];
  generatedPostId?: number;
  reusedExistingPost: boolean;
  outputLanguage: "en";
}
