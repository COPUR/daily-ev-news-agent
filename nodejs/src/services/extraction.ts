import { canonicalDomain } from "../utils/url.js";
import { Topic } from "../domain/persistence.js";
import { textRetrievalTool } from "./retrievalTools.js";

const NUMBER_PATTERN = /\b(\d+(?:\.\d+)?)\s*(kwh|gwh|mwh|km|miles|usd|\$|eur|cny|tl|units|vehicles|percent|%)\b/gi;

const TOPIC_RULES: Array<{ topic: Topic; keywords: string[] }> = [
  {
    topic: Topic.AV,
    keywords: [
      "autonomous vehicle",
      "autonomous vehicles",
      "autonomous driving",
      "autonomous parking",
      "autonomous miles",
      "autonomous trips",
      "autonomous fleet",
      "autonomous car",
      "autonomous cars",
      "autonomous truck",
      "autonomous trucks",
      "autonomous shuttle",
      "autonomous bus",
      "self-driving",
      "robotaxi",
      "driverless",
      "otonom araç",
      "otonom sürüş",
      "fsd",
      "autopilot",
      "cybercab",
    ],
  },
  { topic: Topic.SDV, keywords: ["software-defined vehicle", "sdv", "zonal architecture", "zonal", "over-the-air", "yazılım tanımlı araç"] },
  { topic: Topic.VEHICLE_SOFTWARE, keywords: ["vehicle software", "automotive software", "drive thor", "drive os", "ota", "middleware"] },
  { topic: Topic.BMS, keywords: ["bms", "battery management", "thermal runaway", "cell-level bms", "batarya yönetim"] },
  { topic: Topic.BATTERY, keywords: ["battery", "batarya", "cell", "cathode", "anode", "lfp", "nmc", "bess", "energy storage", "battery storage"] },
  { topic: Topic.EV, keywords: ["electric vehicle", "ev", "charging", "megawatt charging", "şarj"] },
];

const COMPILED_TOPIC_RULES = TOPIC_RULES.map((rule) => ({
  topic: rule.topic,
  patterns: rule.keywords.map((keyword) => {
    const escaped = keyword.toLocaleLowerCase("en-US").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "u");
  }),
}));

const COMPANY_HINTS = [
  "Tesla",
  "BYD",
  "NVIDIA",
  "Openpilot",
  "CATL",
  "Ford",
  "GM",
  "Volkswagen",
  "Hyundai",
  "Rivian",
  "NIO",
  "XPeng",
  "Togg",
  "Panasonic",
  "LG Energy Solution",
  "Samsung SDI",
];

export async function extractFullTextFromUrl(
  url: string,
  options?: { jsRender?: boolean; allowJsRenderFallback?: boolean; minChars?: number },
): Promise<{
  text: string | null;
  language: string | null;
  blocked: boolean;
  blockedReason: string | null;
  finalUrl: string;
}> {
  const retrieved = await textRetrievalTool({
    query: url,
    jsRender: options?.jsRender,
    allowJsRenderFallback: options?.allowJsRenderFallback,
    minChars: options?.minChars,
  });
  return {
    text: retrieved.response,
    language: retrieved.language,
    blocked: retrieved.blocked,
    blockedReason: retrieved.blockedReason,
    finalUrl: retrieved.url,
  };
}

export function classifyTopic(title: string, summary?: string | null, fullText?: string | null): Topic {
  const sections = [
    { text: title, weight: 5 },
    { text: summary || "", weight: 2 },
    { text: fullText || "", weight: 1 },
  ];
  let bestTopic: Topic = Topic.OTHER;
  let bestScore = 0;

  for (const rule of COMPILED_TOPIC_RULES) {
    let score = 0;
    for (const section of sections) {
      const normalized = section.text.toLocaleLowerCase("en-US");
      for (const pattern of rule.patterns) {
        if (pattern.test(normalized)) score += section.weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestTopic = rule.topic;
    }
  }
  return bestTopic;
}

export function extractFacts(title: string, summary: string | null | undefined, fullText: string | null | undefined, url: string) {
  const content = [title, summary || "", fullText || ""].join(" ");
  const numbers = [...content.matchAll(NUMBER_PATTERN)].slice(0, 20).map((match) => ({
    value: match[1],
    unit: match[2],
  }));
  const companies = COMPANY_HINTS.filter((name) => new RegExp(`\\b${name}\\b`, "i").test(content)).slice(0, 12);

  const sentence = content.split(/(?<=[.!?])\s+/).find((item) => item.trim().length > 40) || title;

  return {
    who: companies,
    what: sentence.trim().slice(0, 320),
    when: null,
    where: canonicalDomain(url),
    numbers,
    captured_at: new Date().toISOString(),
  };
}
