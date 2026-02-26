import { fetchRss } from "../connectors/rss.js";
import { fetchScrape } from "../connectors/scrape.js";
import { fetchX } from "../connectors/x.js";
import { fetchGrok } from "../connectors/grok.js";
import type { IngestionConnectorRegistry } from "./ports.js";

export function createDefaultIngestionConnectorRegistry(): IngestionConnectorRegistry {
  return {
    rss: fetchRss,
    scrape: fetchScrape,
    x: fetchX,
    grok: fetchGrok,
  };
}
