import { SourceType, type SourceType as SourceTypeValue } from "../../domain/persistence.js";
import type { JsonRecord } from "../../types/domain.js";
import { validateAndCalibrateSourceSignalConfig } from "../signalCalibration.js";

export type NewsSourceDefinition = {
  sourceType: SourceTypeValue;
  name: string;
  enabled: boolean;
  priority: number;
  pollingMinutes: number;
  tags: string[];
  config: JsonRecord;
};

const teslaPacks = [
  "tesla_actually_smart_summon",
  "tesla_supervised_vs_unsupervised_l4",
  "tesla_end_to_end_neural_pillars",
  "tesla_zero_intervention_commute",
];

const openAiPacks = [
  "openai_long_horizon_tasks",
  "openai_agentic_security",
  "openai_codex_spark",
  "openai_stateful_memory_compaction",
];

const nvidiaPacks = [
  "nvidia_cot_trajectories",
  "nvidia_vla",
  "nvidia_extreme_co_design",
  "nvidia_teacher_to_edge_distillation",
  "nvidia_rubin",
  "nvidia_alpamayo",
];

const evEnergySdvPacks = [
  "ev_battery_cell_chemistry",
  "ev_megawatt_charging_grid",
  "sdv_zonal_ota_software",
];

function rss(input: Omit<NewsSourceDefinition, "sourceType">): NewsSourceDefinition {
  return { sourceType: SourceType.rss, ...input };
}

function scrape(input: Omit<NewsSourceDefinition, "sourceType">): NewsSourceDefinition {
  return { sourceType: SourceType.scrape, ...input };
}

export const NEWS_SOURCE_CATALOG_VERSION = "2026-12-30.1";

export const NEWS_SOURCE_CATALOG: readonly NewsSourceDefinition[] = [
  rss({ name: "Electrek RSS", enabled: true, priority: 40, pollingMinutes: 180, tags: ["EV", "Battery"], config: { url: "https://electrek.co/feed/", includeKeywords: ["ev", "electric vehicle", "battery", "charging", "800v", "lfp"], excludeKeywords: ["coupon roundup", "affiliate deal", "patio solar", "giveaway", "sponsored"], termPacks: [...evEnergySdvPacks, ...teslaPacks], minSignalScore: 1.2 } }),
  rss({ name: "InsideEVs RSS", enabled: true, priority: 45, pollingMinutes: 180, tags: ["EV", "SDV"], config: { url: "https://insideevs.com/rss/articles/all/", includeKeywords: ["ev", "electric vehicle", "sdv", "zonal", "ota", "charging", "battery"], excludeKeywords: ["coupon roundup", "giveaway", "sponsored"], termPacks: [...evEnergySdvPacks, ...teslaPacks], minSignalScore: 1.2 } }),
  scrape({ name: "ICCT Publications (Scrape)", enabled: true, priority: 30, pollingMinutes: 720, tags: ["EV", "Battery"], config: { listUrls: ["https://theicct.org/publications/"], articleLinkSelector: "a[href*='/publication/']", sameDomainOnly: true, linkLimit: 25 } }),
  scrape({ name: "ChargedEVs Newswire (Scrape)", enabled: true, priority: 55, pollingMinutes: 360, tags: ["EV", "Battery"], config: { listUrls: ["https://chargedevs.com/newswire/"], articleLinkSelector: "a[href*='/newswire/']", sameDomainOnly: true, linkLimit: 30, denyPatterns: ["#", "/category/", "/tag/", "/page/"] } }),
  scrape({ name: "electrive.com (Scrape)", enabled: true, priority: 60, pollingMinutes: 240, tags: ["EV", "Battery", "SDV"], config: { listUrls: ["https://www.electrive.com/"], articleLinkSelector: "a[href*='/202']", sameDomainOnly: true, allowPatterns: ["electrive.com/202"], denyPatterns: ["/wp-content/", "/wp-json/"], linkLimit: 40 } }),
  scrape({ name: "GreenCarReports (Scrape)", enabled: true, priority: 65, pollingMinutes: 360, tags: ["EV", "Battery"], config: { listUrls: ["https://www.greencarreports.com/news"], articleLinkSelector: "a.title[href^='/news/']", sameDomainOnly: true, denyPatterns: ["/gallery/", "/image/", "/photos/"], linkLimit: 40, scrapeRssFallback: true, rssFallbackUrls: ["https://feeds.highgearmedia.com/?sites=GreenCarReports"] } }),
  scrape({ name: "Automobilwoche (Scrape)", enabled: true, priority: 66, pollingMinutes: 360, tags: ["EV", "Battery", "SDV", "EU"], config: { listUrls: ["https://www.automobilwoche.de/nachrichten", "https://www.automobilwoche.de/"], articleLinkSelectors: ["a[href*='/amw-']"], fallbackSelectors: [], sameDomainOnly: true, allowPatterns: ["/amw-"], denyPatterns: ["/autohandel", "/ueber-uns", "/kontakt", "/impressum", "/datenschutz", "/mediadaten", "/author/", "/events/", "/awards/", "/datencenter/", "/tag/", "/kategorie/", "/newsletters", "/abo", "/jobs", "/podcast", "/webinare", "/resizer/", "#"], linkLimit: 60, scrapeRssFallback: true, resolveArticleDates: true, requirePublishedAt: true, articleDateConcurrency: 3 } }),
  scrape({ name: "Autohome China News (Scrape)", enabled: true, priority: 62, pollingMinutes: 240, tags: ["EV", "Battery", "SDV", "AV", "CN"], config: { listUrls: ["https://www.autohome.com.cn/news/{YYYYMM}/"], articleLinkSelector: "a[href*='/news/202'][href*='.html']", articleLinkSelectors: ["a[href*='/news/202'][href*='.html']", "a[href*='autohome.com.cn/news/202'][href*='.html']"], sameDomainOnly: true, allowPatterns: ["autohome.com.cn/news/202", ".html"], denyPatterns: ["#pvareaid", "/dealer/", "/price/", "/spec/", "/video/", "/pic/"], linkLimit: 60, resolveArticleDates: true, requirePublishedAt: true, articleDateConcurrency: 3 } }),
  rss({ name: "CarbonCredits RSS", enabled: true, priority: 70, pollingMinutes: 360, tags: ["EV", "Battery"], config: { url: "https://carboncredits.com/rss" } }),
  scrape({ name: "TU Berlin News (Scrape)", enabled: true, priority: 80, pollingMinutes: 1440, tags: ["EV", "Battery"], config: { listUrls: ["https://www.tu.berlin/en/news"], articleLinkSelector: "a[href*='/en/news/detail/']", sameDomainOnly: true, linkLimit: 40 } }),
  scrape({ name: "IRU Newsroom (Scrape)", enabled: true, priority: 90, pollingMinutes: 1440, tags: ["EV", "Battery", "Policy"], config: { listUrls: ["https://www.iru.org/news-resources/newsroom"], articleLinkSelector: "a[href*='/news-resources/newsroom/']", sameDomainOnly: true, linkLimit: 40 } }),
  scrape({ name: "TruckingInfo News (Scrape)", enabled: false, priority: 95, pollingMinutes: 720, tags: ["EV", "Battery"], config: { listUrls: ["https://www.truckinginfo.com/news"], articleLinkSelector: "a[href*='/news/']", allowPatterns: ["truckinginfo.com/news/"], sameDomainOnly: true, jsRender: true, linkLimit: 30 } }),
  scrape({ name: "Batteries News", enabled: false, priority: 120, pollingMinutes: 360, tags: ["Battery"], config: { listUrls: ["https://www.batteriesnews.com/"], articleLinkSelector: "a[href*='/news/']" } }),
  rss({ name: "NotATeslaApp", enabled: true, priority: 100, pollingMinutes: 180, tags: ["Tesla", "FSD", "AV", "SDV", "EV"], config: { url: "https://www.notateslaapp.com/rss", includeKeywords: ["fsd", "autopilot", "summon", "banish", "autopark", "cybercab", "robotaxi", "end-to-end", "intervention", "disengagement"], excludeKeywords: ["giveaway", "merch", "sponsored"], termPacks: [...teslaPacks, "sdv_zonal_ota_software"], minSignalScore: 1.5 } }),
  rss({ name: "Teslarati", enabled: true, priority: 101, pollingMinutes: 180, tags: ["Tesla", "EV", "Space"], config: { url: "https://www.teslarati.com/feed/" } }),
  rss({ name: "NVIDIA Newsroom", enabled: true, priority: 102, pollingMinutes: 240, tags: ["Alpamayo", "AI", "AV", "Vehicle Software"], config: { url: "https://nvidianews.nvidia.com/rss", includeKeywords: ["physical ai", "robotics", "autonomous", "drive thor", "drive os", "cosmos", "halos", "world model"], excludeKeywords: ["gaming laptop", "geforce sale", "promotional"], termPacks: [...nvidiaPacks, "sdv_zonal_ota_software"], minSignalScore: 1.5 } }),
  scrape({ name: "OpenAI Newsroom", enabled: true, priority: 103, pollingMinutes: 360, tags: ["LLM", "GPT-5", "AI"], config: { listUrls: ["https://openai.com/news/"], articleLinkSelectors: ["a[href*='/index/']", "article a[href]", "main a[href]"], sameDomainOnly: true, allowPatterns: ["openai.com/index/"], denyPatterns: ["/careers/", "/api/", "/safety/", "/research/", "#"], linkLimit: 60, scrapeRssFallback: true, includeKeywords: ["agentic", "agents", "computer-using", "prompt injection", "reasoning", "memory", "codex"], excludeKeywords: ["careers", "press kit", "legal"], termPacks: openAiPacks, minSignalScore: 1.5 } }),
  rss({ name: "CnevPost", enabled: true, priority: 104, pollingMinutes: 180, tags: ["China", "AV", "EV", "Battery"], config: { url: "https://cnevpost.com/feed/", includeKeywords: ["ev", "battery", "megawatt", "1000kw", "charging", "lfp", "autonomous"], excludeKeywords: ["giveaway", "sponsored"], termPacks: [...evEnergySdvPacks, ...teslaPacks], minSignalScore: 1.2 } }),
  rss({ name: "Tesla Oracle", enabled: true, priority: 105, pollingMinutes: 180, tags: ["Tesla", "EV", "SDV"], config: { url: "https://www.teslaoracle.com/feed/", includeKeywords: ["fsd", "autonomy", "autonomous", "cybercab", "robotaxi", "unsupervised", "neural", "intervention", "disengagement"], excludeKeywords: ["giveaway", "accessory review", "sponsored"], termPacks: [...teslaPacks, "sdv_zonal_ota_software"], minSignalScore: 1.5 } }),
  scrape({ name: "(Not An) FSD Tracker", enabled: true, priority: 106, pollingMinutes: 240, tags: ["Tesla", "FSD", "AV"], config: { listUrls: ["https://notanfsdtracker.com/"], articleLinkSelectors: ["article a[href]", "main a[href]", "a[href*='notanfsdtracker.com']"], sameDomainOnly: true, allowPatterns: ["notanfsdtracker.com"], denyPatterns: ["/wp-admin/", "/wp-login", "/tag/", "/category/", "#"], linkLimit: 50, scrapeRssFallback: true, includeKeywords: ["fsd", "smart summon", "banish", "intervention", "disengagement", "end-to-end", "telemetry"], excludeKeywords: ["merch", "giveaway", "sponsored"], termPacks: teslaPacks, minSignalScore: 1.5 } }),
  scrape({ name: "OpenAI Research", enabled: true, priority: 107, pollingMinutes: 360, tags: ["GPT-5", "Agents", "LLM", "AI"], config: { listUrls: ["https://openai.com/research/"], articleLinkSelectors: ["a[href*='/index/']", "article a[href]", "main a[href]"], sameDomainOnly: true, allowPatterns: ["openai.com/index/"], denyPatterns: ["/careers/", "/api/", "/news/", "/safety/", "#"], linkLimit: 60, scrapeRssFallback: true, includeKeywords: ["agentic", "agents", "long-horizon", "multi-hour", "deep research", "memory", "security"], excludeKeywords: ["careers", "policy", "legal"], termPacks: openAiPacks, minSignalScore: 1.5 } }),
  rss({ name: "TLDR AI", enabled: true, priority: 108, pollingMinutes: 240, tags: ["AI", "Research"], config: { url: "https://tldr.tech/api/rss/ai" } }),
  scrape({ name: "AVIA Newsroom", enabled: true, priority: 109, pollingMinutes: 360, tags: ["AV", "Policy"], config: { listUrls: ["https://www.theavindustry.org/press-release", "https://www.theavindustry.org/blog"], articleLinkSelectors: ["a[href^='/press-release/']", "a[href^='/blog/']", "a[href*='theavindustry.org/press-release/']", "a[href*='theavindustry.org/blog/']"], sameDomainOnly: true, allowPatterns: ["theavindustry.org/press-release/", "theavindustry.org/blog/"], denyPatterns: ["/tag/", "/category/", "#"], linkLimit: 50, scrapeRssFallback: true } }),
  scrape({ name: "The Batch (DeepLearning.ai)", enabled: true, priority: 130, pollingMinutes: 360, tags: ["AI", "Research"], config: { listUrls: ["https://www.deeplearning.ai/the-batch/"], articleLinkSelectors: ["a[href*='/the-batch/issue-']", "a[href*='/the-batch/'][href*='-']"], sameDomainOnly: true, allowPatterns: ["deeplearning.ai/the-batch/"], denyPatterns: ["/tag/", "/about/", "/search/", "#"], linkLimit: 80, scrapeRssFallback: true } }),
  rss({ name: "Hugging Face Blog", enabled: true, priority: 131, pollingMinutes: 360, tags: ["Open Source AI", "AI"], config: { url: "https://huggingface.co/blog/feed.xml", itemLimit: 100 } }),
  rss({ name: "Tesla North", enabled: true, priority: 132, pollingMinutes: 240, tags: ["Tesla", "FSD", "EV"], config: { url: "https://teslanorth.com/feed/" } }),
  scrape({ name: "Wayve News", enabled: true, priority: 133, pollingMinutes: 360, tags: ["AV", "End-to-End", "SDV"], config: { listUrls: ["https://wayve.ai/press/"], articleLinkSelectors: ["a[href*='/press/']", "article a[href]", "main a[href]"], sameDomainOnly: true, allowPatterns: ["wayve.ai/press/"], denyPatterns: ["/tag/", "/category/", "#"], linkLimit: 50, scrapeRssFallback: true, includeKeywords: ["embodied ai", "world model", "autonomous driving", "end-to-end", "gaia"], excludeKeywords: ["careers", "sponsored"], termPacks: ["nvidia_vla", "tesla_end_to_end_neural_pillars", "sdv_zonal_ota_software"], minSignalScore: 1.5 } }),
  rss({ name: "The Neuron", enabled: true, priority: 134, pollingMinutes: 360, tags: ["AI", "Policy"], config: { url: "https://www.theneuron.ai/feed" } }),
  rss({ name: "WardsAuto Tech", enabled: true, priority: 135, pollingMinutes: 360, tags: ["AV", "Industry"], config: { url: "https://www.wardsauto.com/feeds/news/" } }),
  rss({ name: "Techpresso", enabled: false, priority: 136, pollingMinutes: 360, tags: ["AI", "Context"], config: { url: "https://www.techpresso.xyz/feed" } }),
  scrape({ name: "TRM Labs Blog", enabled: true, priority: 137, pollingMinutes: 360, tags: ["Blockchain Intelligence", "Crypto Compliance", "Security"], config: { listUrls: ["https://www.trmlabs.com/resources/blog"], articleLinkSelectors: ["a[href^='/resources/blog/']", "a[href^='https://www.trmlabs.com/resources/blog/']"], sameDomainOnly: true, allowPatterns: ["trmlabs.com/resources/blog/"], denyPatterns: ["#"], linkLimit: 40, resolveArticleDates: true, requirePublishedAt: true, articleDateConcurrency: 3 } }),
  rss({ name: "Energy-Storage.News", enabled: true, priority: 160, pollingMinutes: 360, tags: ["Battery Tech", "Energy Storage"], config: { url: "https://www.energy-storage.news/feed/", includeKeywords: ["bess", "bms", "battery storage", "lfp", "thermal runaway", "mwh", "gwh"], excludeKeywords: ["sponsored", "webinar promo"], termPacks: evEnergySdvPacks, minSignalScore: 1.2 } }),
];

export function validateNewsSourceCatalog(catalog: readonly NewsSourceDefinition[] = NEWS_SOURCE_CATALOG): void {
  const names = new Set<string>();
  for (const source of catalog) {
    if (!source.name.trim() || names.has(source.name)) throw new Error(`Duplicate or empty source name: ${source.name}`);
    names.add(source.name);
    if (![SourceType.rss, SourceType.scrape].includes(source.sourceType as "rss" | "scrape")) {
      throw new Error(`Unsupported catalog source type: ${source.sourceType}`);
    }
    if (!Number.isInteger(source.pollingMinutes) || source.pollingMinutes < 15) {
      throw new Error(`Invalid polling interval for ${source.name}`);
    }
    const urls = source.sourceType === SourceType.rss
      ? [String(source.config.url ?? "")]
      : Array.isArray(source.config.listUrls) ? source.config.listUrls.map(String) : [];
    if (!urls.length) throw new Error(`Missing URL for ${source.name}`);
    for (const raw of urls) {
      const url = new URL(raw);
      if (url.protocol !== "https:") throw new Error(`Catalog URL must use HTTPS: ${source.name}`);
      if (url.username || url.password) throw new Error(`Catalog URL must not contain credentials: ${source.name}`);
    }
    const fallbackUrls = source.sourceType === SourceType.scrape && Array.isArray(source.config.rssFallbackUrls)
      ? source.config.rssFallbackUrls.map(String)
      : [];
    for (const raw of fallbackUrls) {
      const url = new URL(raw);
      if (url.protocol !== "https:") throw new Error(`Fallback catalog URL must use HTTPS: ${source.name}`);
      if (url.username || url.password) throw new Error(`Fallback catalog URL must not contain credentials: ${source.name}`);
    }
    validateAndCalibrateSourceSignalConfig(source.config, {
      allowEmptyTermPacksAsAll: true,
    });
  }
}

validateNewsSourceCatalog();
