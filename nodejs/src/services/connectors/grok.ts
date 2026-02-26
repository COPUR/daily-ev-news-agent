import { env } from "../../config/env.js";
import type { ConnectorResult } from "../../types/domain.js";
import { formatError } from "../../utils/errors.js";
import { llmGatewayService } from "../llmGateway/index.js";

interface GrokItem {
  title: string;
  url: string;
  summary?: string;
  published_at?: string;
}

export async function fetchGrok(
  sourceConfig: Record<string, unknown>,
  sourceName: string,
): Promise<ConnectorResult> {
  if (!env.XAI_API_KEY) {
    return {
      records: [],
      warnings: ["Grok connector disabled: XAI_API_KEY not configured"],
      errors: [],
    };
  }

  const query = String(sourceConfig.query ?? "EV SDV battery news").trim();
  const limit = Number(sourceConfig.limit ?? 10);

  const prompt = `Return latest EV/SDV/Battery news links as strict JSON array. Fields: title,url,summary,published_at. Query: ${query}. Limit: ${Math.max(1, Math.min(limit, 15))}`;

  try {
    const completion = await llmGatewayService.runPrompt({
      provider: "xai",
      prompt,
      temperature: 0.1,
      timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
      model: env.XAI_MODEL,
      endpointUrl: env.XAI_BASE_URL,
      apiKey: env.XAI_API_KEY,
    });
    const content = completion.content ?? "[]";
    const start = String(content).indexOf("[");
    const end = String(content).lastIndexOf("]");
    const raw = start >= 0 && end > start ? String(content).slice(start, end + 1) : "[]";

    const parsed = JSON.parse(raw) as GrokItem[];
    const records = parsed
      .slice(0, Math.max(1, Math.min(limit, 20)))
      .filter((item) => item.url)
      .map((item) => ({
        externalId: item.url,
        title: item.title || item.url,
        url: item.url,
        summary: item.summary,
        publishedAt: item.published_at ? new Date(item.published_at) : undefined,
        payload: { sourceName, query },
      }));

    return { records, warnings: [], errors: [] };
  } catch (error) {
    return {
      records: [],
      warnings: [],
      errors: [`Grok fetch failed for ${sourceName}: ${formatError(error)}`],
    };
  }
}
