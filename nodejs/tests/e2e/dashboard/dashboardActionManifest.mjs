export const DASHBOARD_SCREENS = [
  "setup",
  "review",
  "operations",
  "debugger",
  "administration",
  "overview",
  "sources",
  "xusers",
  "x-api",
  "news",
  "news-tr",
  "newsletter",
  "newsletter-tr",
  "observability",
  "logs",
  "config",
  "local-llm",
  "llm-editor",
  "versions",
  "cpo-sources",
  "cpo-pipeline",
  "cpo-results",
];

export const SCRAPER_MANAGEMENT_ACTIONS = [
  "proposal.refresh",
  "proposal.approve",
  "proposal.reject-after-rerender",
  "proposal.open-latest-trace",
  "pipeline.run",
  "source.preview-signals",
  "source.row-edit",
  "source.row-priority",
  "source.create",
  "source.update",
  "source.explicit-toggle",
  "source.row-toggle",
  "source.explicit-delete",
  "source.row-delete",
];

export const TURKISH_PUBLISHING_ACTIONS = [
  "tr-news.prepare-x-draft",
  "tr-news.approve-and-publish-x",
  "tr-newsletter.delivery-visibility",
];

export const NATIVE_BOUNDARIES = [
  "passkey.browser-ceremony",
  "x.oauth-provider-redirect",
  "x.live-publish",
];
