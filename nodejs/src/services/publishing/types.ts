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
  selectedArticleIds: string[];
  generatedPostId?: string;
  reusedExistingPost: boolean;
  outputLanguage: "en" | "tr";
  generatedBy?: string;
  fallbackReason?: string;
}
