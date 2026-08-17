import { SCRAPER_HTTP_RETRY_POLICY, secureGetText } from "../http/publicHttpClient.js";

type RobotsRule = { allow: boolean; path: string };
type RobotsGroup = { agents: string[]; rules: RobotsRule[]; crawlDelayMs: number | null };
type RobotsDecision = { allowed: boolean; crawlDelayMs: number | null; source: "robots" | "missing" };

function productToken(userAgent: string): string {
  return userAgent.trim().split(/[\s/]/)[0]?.toLowerCase() || "*";
}

export function parseRobotsTxt(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let sawRule = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line.includes(":")) continue;
    const separator = line.indexOf(":");
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!current || sawRule) {
        current = { agents: [], rules: [], crawlDelayMs: null };
        groups.push(current);
        sawRule = false;
      }
      if (value) current.agents.push(value.toLowerCase());
    } else if (current && (key === "allow" || key === "disallow")) {
      sawRule = true;
      if (value) current.rules.push({ allow: key === "allow", path: value });
    } else if (current && key === "crawl-delay") {
      sawRule = true;
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelayMs = Math.min(seconds * 1000, 60_000);
    }
  }
  return groups;
}

export function evaluateRobots(groups: RobotsGroup[], targetUrl: string, userAgent: string): RobotsDecision {
  const token = productToken(userAgent);
  const matches = groups.map((group) => ({
    group,
    score: Math.max(-1, ...group.agents.map((agent) => agent === "*" ? 0 : token.includes(agent) ? agent.length : -1)),
  })).filter((entry) => entry.score >= 0);
  if (!matches.length) return { allowed: true, crawlDelayMs: null, source: "robots" };
  const bestScore = Math.max(...matches.map((entry) => entry.score));
  const selected = matches.filter((entry) => entry.score === bestScore).map((entry) => entry.group);
  const path = `${new URL(targetUrl).pathname}${new URL(targetUrl).search}`;
  const rules = selected.flatMap((group) => group.rules).filter((rule) => path.startsWith(rule.path));
  rules.sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  const delays = selected.map((group) => group.crawlDelayMs).filter((value): value is number => value !== null);
  return {
    allowed: rules[0]?.allow ?? true,
    crawlDelayMs: delays.length ? Math.max(...delays) : null,
    source: "robots",
  };
}

export class RobotsService {
  private readonly cache = new Map<string, { expiresAt: number; groups: RobotsGroup[] | null }>();

  constructor(private readonly options: {
    userAgent: string;
    timeoutMs: number;
    ttlMs?: number;
    fetchText?: typeof secureGetText;
  }) {}

  async canFetch(targetUrl: string): Promise<RobotsDecision> {
    const url = new URL(targetUrl);
    const origin = url.origin;
    const now = Date.now();
    let cached = this.cache.get(origin);
    if (!cached || cached.expiresAt <= now) {
      try {
        const response = await (this.options.fetchText ?? secureGetText)({
          url: `${origin}/robots.txt`,
          timeoutMs: this.options.timeoutMs,
          maxRedirects: 3,
          maxBytes: 512_000,
          retryPolicy: SCRAPER_HTTP_RETRY_POLICY,
          headers: { "User-Agent": this.options.userAgent, Accept: "text/plain,*/*;q=0.5" },
        });
        cached = {
          expiresAt: now + (this.options.ttlMs ?? 15 * 60_000),
          groups: response.statusCode >= 200 && response.statusCode < 300 ? parseRobotsTxt(response.body) : null,
        };
      } catch {
        cached = { expiresAt: now + (this.options.ttlMs ?? 15 * 60_000), groups: null };
      }
      this.cache.set(origin, cached);
    }
    return cached.groups
      ? evaluateRobots(cached.groups, targetUrl, this.options.userAgent)
      : { allowed: true, crawlDelayMs: null, source: "missing" };
  }
}
