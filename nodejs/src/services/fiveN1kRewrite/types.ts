import type { LlmGatewayChatRequest, LlmGatewayResponse } from "../llmGateway/types.js";

export type FiveN1kEvidenceItem = {
  title: string;
  url: string;
  summary?: string | null;
  fullText?: string | null;
  publishedAt?: string | null;
  sourceName?: string | null;
  facts?: Record<string, unknown> | null;
  entities?: Record<string, unknown> | null;
};

export type FiveWBreakdown = {
  ne: string;
  nerede: string;
  ne_zaman: string;
  nasil: string;
  neden: string;
  kim: string;
};

export type VoiceScriptSegment = {
  slide: string;
  text: string;
};

export type Den5n1kConfig = {
  provider: "ollama";
  ollamaBaseUrl: string;
  ollamaModel: string;
  minDurationSeconds: number;
  maxDurationSeconds: number;
  targetDurationSeconds: number;
  templateVersion: "editorial-communication-v1";
  tone: string;
  persona: string;
  forbiddenTerms: string[];
};

export type Den5n1kDraft = {
  title: string;
  summary: string;
  five_w: FiveWBreakdown;
  turkiye: string;
  script: VoiceScriptSegment[];
  estimatedDurationSeconds: number;
  provider: "ollama";
  model: string;
  templateVersion: "editorial-communication-v1";
  sourceUrl: string;
};

export type Rewrite5n1kRequest = {
  items: FiveN1kEvidenceItem[];
  primaryUrl?: string;
};

export type Rewrite5n1kGatewayPort = {
  runChat: (request: LlmGatewayChatRequest) => Promise<LlmGatewayResponse>;
};

export type Rewrite5n1kDeps = {
  llmGateway?: Rewrite5n1kGatewayPort;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
  providerOverride?: string;
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
  timeoutMs?: number;
};

export class Den5n1kRewriteError extends Error {
  readonly code: string;

  constructor(message: string, code = "den_5n1k_rewrite_rejected") {
    super(message);
    this.name = "Den5n1kRewriteError";
    this.code = code;
  }
}
