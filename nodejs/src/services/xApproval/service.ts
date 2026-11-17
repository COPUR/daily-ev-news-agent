import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { resolveExpectedXUsername } from "../../config/xAccount.js";
import type { XPostRewriteAgentPort } from "../newsPublishing/ports.js";
import { containsPublishingSecret } from "../newsPublishing/guardrails.js";
import { XPublishError } from "../xPublishError.js";
import type { XApprovalPublishingPort, XApprovalRepositoryPort } from "./ports.js";
import { X_APPROVAL_STATUSES, type PrepareXApprovalResult, type XApprovalDraft, type XApprovalStatus } from "./types.js";

export class XApprovalValidationError extends Error {}

const MAX_HOURS = 72;
const MAX_ITEMS = 5;
const MAX_NOTE_CHARS = 500;
const ACTOR_PATTERN = /^[a-zA-Z0-9._:@ -]+$/;
export const EXPECTED_X_ACCOUNT = resolveExpectedXUsername();
const REQUIRED_X_SCOPES = ["tweet.read", "users.read", "tweet.write", "offline.access"];

export type XApprovalPrepareOptions = {
  signal?: AbortSignal;
};

function assertPreparationActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new XApprovalValidationError("Editorial draft preparation was cancelled before completion.");
  }
}

function boundedHours(value: unknown): number {
  const hours = Number(value ?? 21);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS) {
    throw new XApprovalValidationError(`hours must be an integer between 1 and ${MAX_HOURS}.`);
  }
  return hours;
}

function boundedLimit(value: unknown): number {
  const limit = Number(value ?? MAX_ITEMS);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ITEMS) {
    throw new XApprovalValidationError(`maxItems must be an integer between 1 and ${MAX_ITEMS}.`);
  }
  return limit;
}

function actor(value: unknown, fallback: string): string {
  const normalized = String(value || fallback).trim().slice(0, 80);
  if (!normalized || !ACTOR_PATTERN.test(normalized)) {
    throw new XApprovalValidationError("actor contains unsupported characters.");
  }
  return normalized;
}

function note(value: unknown): string | null {
  if (value == null || String(value).trim() === "") return null;
  const normalized = String(value).replace(/\s+/g, " ").trim();
  if (normalized.length > MAX_NOTE_CHARS) {
    throw new XApprovalValidationError(`note must be at most ${MAX_NOTE_CHARS} characters.`);
  }
  return normalized;
}

export function xApprovalConfirmationPhrase(draft: XApprovalDraft, decision: "approve" | "reject"): string {
  return `${decision === "approve" ? "APPROVE" : "REJECT"} ${draft.id}`;
}

export function xApprovalPublishConfirmationPhrase(draft: XApprovalDraft): string {
  return `PUBLISH_X|${draft.id}|${draft.contentHash}|@${resolveExpectedXUsername()}`;
}

function assertSafePost(draft: XApprovalDraft): void {
  const text = draft.rewrittenText.trim();
  if (!text || [...text].length > env.X_PREMIUM_POST_MAX_CHARACTERS) {
    throw new XApprovalValidationError("X draft failed final Premium length validation.");
  }
  const outputUrls = text.match(/https?:\/\/[^\s]+/gi) ?? [];
  if (!draft.sourceUrl || outputUrls.some((url) => url !== draft.sourceUrl) || outputUrls.length > 1) {
    throw new XApprovalValidationError("X draft contains an unapproved source link.");
  }
  if (containsPublishingSecret(text)) {
    throw new XApprovalValidationError("X draft failed final DLP validation.");
  }
  if (!/^[a-f0-9]{64}$/i.test(draft.contentHash)
    || crypto.createHash("sha256").update(draft.rewrittenText).digest("hex") !== draft.contentHash) {
    throw new XApprovalValidationError("X draft content hash does not match the stored text.");
  }
}

export class XApprovalService {
  constructor(
    private readonly repository: XApprovalRepositoryPort,
    private readonly rewriteAgent?: XPostRewriteAgentPort,
    private readonly now: () => Date = () => new Date(),
    private readonly publishing?: XApprovalPublishingPort,
  ) {}

  private async checkPublishingPreflight() {
    if (!this.publishing) throw new XApprovalValidationError("MCP X publishing is not configured.");
    const result = await this.publishing.preflight();
    const granted = new Set(result.scopes.map((scope) => String(scope).trim()));
    const missing = REQUIRED_X_SCOPES.filter((scope) => !granted.has(scope));
    const expectedAccount = resolveExpectedXUsername();
    if (!result.connected || result.username.toLowerCase() !== expectedAccount) {
      throw new XApprovalValidationError(`X publishing requires the managed @${expectedAccount} account.`);
    }
    if (missing.length) {
      throw new XApprovalValidationError(`X publishing preflight is missing scopes: ${missing.join(", ")}.`);
    }
    const expiry = Date.parse(result.accessTokenExpiresAt);
    if (!Number.isFinite(expiry) || expiry <= this.now().getTime()) {
      throw new XApprovalValidationError("X publishing token is expired.");
    }
    return result;
  }

  async list(input: { hours?: number; status?: XApprovalStatus; limit?: number } = {}): Promise<XApprovalDraft[]> {
    const hours = boundedHours(input.hours);
    const limit = boundedLimit(input.limit);
    if (input.status && !X_APPROVAL_STATUSES.includes(input.status)) {
      throw new XApprovalValidationError("Unsupported approval status.");
    }
    const until = this.now();
    return this.repository.listDrafts({
      since: new Date(until.getTime() - hours * 3_600_000),
      status: input.status,
      limit,
    });
  }

  async getDraft(id: string): Promise<XApprovalDraft> {
    const normalized = String(id || "").trim();
    if (!/^[a-f0-9-]{16,64}$/i.test(normalized)) {
      throw new XApprovalValidationError("draftId has an invalid format.");
    }
    const draft = await this.repository.findById(normalized);
    if (!draft) throw new XApprovalValidationError("X approval draft was not found.");
    return draft;
  }

  async prepare(input: {
    hours?: number;
    maxItems?: number;
    language?: "en" | "tr";
    requestedBy?: string;
  } = {}, rewriteAgentOverride?: XPostRewriteAgentPort, options: XApprovalPrepareOptions = {}): Promise<PrepareXApprovalResult> {
    assertPreparationActive(options.signal);
    const rewriteAgent = rewriteAgentOverride ?? this.rewriteAgent;
    if (!rewriteAgent) {
      throw new XApprovalValidationError("A bounded editorial rewrite capability is required for draft preparation.");
    }
    const requestedAt = this.now();
    const hours = boundedHours(input.hours);
    const limit = boundedLimit(input.maxItems);
    const language = input.language === "en" ? "en" : "tr";
    const requestedBy = actor(input.requestedBy, "mcp-local-operator");
    const workflowId = `mcp-hitl-${crypto.randomUUID()}`;
    const candidates = await this.repository.findTeslaCandidates({
      since: new Date(requestedAt.getTime() - hours * 3_600_000),
      until: requestedAt,
      limit,
    });
    assertPreparationActive(options.signal);
    const drafts: XApprovalDraft[] = [];
    let createdCount = 0;
    let existingCount = 0;
    let failedCount = 0;

    // Local inference is intentionally sequential to bound GPU and model pressure.
    for (const candidate of candidates) {
      assertPreparationActive(options.signal);
      const existing = await this.repository.findByArticle({ articleId: candidate.articleId, language });
      assertPreparationActive(options.signal);
      if (existing) {
        drafts.push(existing);
        existingCount += 1;
        continue;
      }
      try {
        const rewrite = await rewriteAgent.rewrite({
          documentId: workflowId,
          collectionId: "tesla-x-approval",
          articleId: candidate.articleId,
          language,
          title: candidate.title,
          summary: candidate.summary,
          fullText: candidate.fullText,
          extractedFacts: candidate.extractedFacts,
          entities: candidate.entities,
          url: candidate.url,
          topic: candidate.topic,
          publishedAt: candidate.publishedAt,
          rawPayload: null,
        });
        assertPreparationActive(options.signal);
        const result = await this.repository.createPendingDraft({
          workflowId,
          candidate,
          language,
          rewrite,
          requestedBy,
          requestedAt,
        });
        drafts.push(result.draft);
        if (result.created) createdCount += 1;
        else existingCount += 1;
      } catch {
        assertPreparationActive(options.signal);
        failedCount += 1;
      }
    }

    return {
      workflowId,
      requestedAt: requestedAt.toISOString(),
      hours,
      candidateCount: candidates.length,
      createdCount,
      existingCount,
      failedCount,
      drafts,
    };
  }

  async decide(input: {
    draftId: string;
    decision: "approve" | "reject";
    reviewer: string;
    note?: string | null;
    confirmation: string;
  }): Promise<XApprovalDraft> {
    const draft = await this.getDraft(input.draftId);
    if (draft.status !== "pending_approval") {
      throw new XApprovalValidationError(`Draft is already ${draft.status}.`);
    }
    const expected = xApprovalConfirmationPhrase(draft, input.decision);
    if (input.confirmation !== expected) {
      throw new XApprovalValidationError("Human confirmation phrase did not match the requested decision.");
    }
    return this.repository.decide({
      id: draft.id,
      decision: input.decision,
      reviewer: actor(input.reviewer, "local-human-reviewer"),
      note: note(input.note),
      decidedAt: this.now(),
      confirmationSha256: crypto.createHash("sha256").update(input.confirmation).digest("hex"),
    });
  }

  async publish(input: {
    draftId: string;
    actor: string;
    confirmation: string;
  }): Promise<{ draft: XApprovalDraft; alreadyPosted: boolean }> {
    const draft = await this.getDraft(input.draftId);
    if (draft.status === "posted") return { draft, alreadyPosted: true };
    if (draft.status === "posting") {
      throw new XApprovalValidationError("X publication is already in progress.");
    }
    if (draft.status === "uncertain") {
      throw new XApprovalValidationError("X delivery is uncertain; reconcile the account before retrying.");
    }
    if (!(["approved", "failed"] as XApprovalStatus[]).includes(draft.status)) {
      throw new XApprovalValidationError("Draft must be approved before X publication.");
    }
    if (draft.language !== "tr") {
      throw new XApprovalValidationError("X publication requires a Turkish draft.");
    }
    const expected = xApprovalPublishConfirmationPhrase(draft);
    if (input.confirmation !== expected) {
      throw new XApprovalValidationError("Human publication confirmation does not match the immutable X draft.");
    }
    assertSafePost(draft);
    await this.checkPublishingPreflight();
    const confirmedAt = this.now();
    const posting = await this.repository.activateForPublishing({
      id: draft.id,
      contentHash: draft.contentHash,
      actor: actor(input.actor, "local-human-publisher"),
      account: resolveExpectedXUsername(),
      confirmedAt,
      confirmationSha256: crypto.createHash("sha256").update(input.confirmation).digest("hex"),
    });
    assertSafePost(posting);
    try {
      const result = await this.publishing!.post(posting.rewrittenText);
      return {
        draft: await this.repository.markPosted(posting.id, result, this.now()),
        alreadyPosted: false,
      };
    } catch (error) {
      const status = error instanceof XPublishError && error.outcome === "failed" ? "failed" : "uncertain";
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = containsPublishingSecret(rawMessage) ? "X provider operation failed" : rawMessage.slice(0, 500);
      await this.repository.markFailed(posting.id, status, safeMessage, this.now());
      throw new XApprovalValidationError(
        status === "uncertain"
          ? "X delivery outcome is uncertain; automatic retry is blocked."
          : safeMessage,
      );
    }
  }
}
