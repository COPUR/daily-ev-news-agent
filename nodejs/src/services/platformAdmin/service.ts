import type { Request } from "express";
import type { SchedulerJobExecutionResult, SchedulerJobId, SchedulerJobStatus } from "../scheduler.js";
import { isValidXOAuthClientId } from "../xOAuth/clientIdPolicy.js";
import type { PlatformAdminAuthPort, PlatformAdminRuntimePort, PlatformAdminSchedulerPort } from "./ports.js";

function createPlatformError(statusCode: number, code: string, message: string): Error & { statusCode: number; code: string } {
  const error = new Error(message) as Error & { statusCode: number; code: string };
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return undefined;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return undefined;
}

export function parseSchedulerJobId(rawValue: unknown): SchedulerJobId {
  const id = String(rawValue || "").trim().toLowerCase();
  if (id === "daily_pipeline" || id === "cpo_sources_hourly") return id;
  throw createPlatformError(400, "invalid_scheduler_job", `Unsupported scheduler job id: ${id || "<empty>"}`);
}

export class PlatformAdminApplicationService {
  constructor(
    private readonly authPort: PlatformAdminAuthPort,
    private readonly schedulerPort: PlatformAdminSchedulerPort,
    private readonly runtimePort: PlatformAdminRuntimePort,
    private readonly options: {
      requireSecretAuth: boolean;
    },
  ) {}

  authenticate(username: unknown, password: unknown, request?: Request) {
    return this.authPort.authenticate(String(username ?? ""), String(password ?? ""), request);
  }

  authTokenSessionPolicy() {
    return this.authPort.tokenSessionPolicy();
  }

  async logout(request: Request) {
    const context = await this.authPort.logout(request);
    return { status: "ok" as const, ...context };
  }

  async authorizeBusinessRequest(request: Request) {
    const token = await this.authPort.authorizeRequest(request);
    return {
      status: "ok" as const,
      message: "secured business endpoint reached",
      role: token.role,
      token,
    };
  }

  async authorizeOperatorAccess(request: Request) {
    return this.authPort.authorizeRequest(request);
  }

  async authorizeOwnerAccess(request: Request) {
    const context = await this.authPort.authorizeRequest(request);
    if (context.role !== "owner") {
      throw createPlatformError(403, "owner_role_required", "Owner role is required for this action");
    }
    return context;
  }

  listSchedulerJobsOverview() {
    const status = this.schedulerPort.schedulerStatus();
    const items = this.schedulerPort.listSchedulerJobs();
    return {
      startedAt: status.startedAt,
      timezone: status.timezone,
      total: items.length,
      items,
    };
  }

  updateSchedulerJob(args: {
    jobIdRaw: unknown;
    expressionRaw?: unknown;
    enabledRaw?: unknown;
  }): SchedulerJobStatus {
    const jobId = parseSchedulerJobId(args.jobIdRaw);
    const patch: { expression?: string; enabled?: boolean } = {};

    if (args.expressionRaw !== undefined) {
      patch.expression = String(args.expressionRaw || "").trim();
    }
    if (args.enabledRaw !== undefined) {
      const enabled = parseBooleanFlag(args.enabledRaw);
      if (enabled === undefined) {
        throw createPlatformError(400, "invalid_scheduler_enabled", "enabled must be a boolean-like value");
      }
      patch.enabled = enabled;
    }

    if (patch.expression === undefined && patch.enabled === undefined) {
      throw createPlatformError(
        400,
        "scheduler_patch_required",
        "At least one of expression or enabled must be provided.",
      );
    }

    return this.schedulerPort.updateSchedulerJob(jobId, patch);
  }

  runSchedulerJob(args: {
    jobIdRaw: unknown;
  }): Promise<SchedulerJobExecutionResult> {
    const jobId = parseSchedulerJobId(args.jobIdRaw);
    return this.schedulerPort.dispatchSchedulerJob(jobId);
  }

  async authorizeSecretAdminAccess(request: Request): Promise<void> {
    if (!this.options.requireSecretAuth) return;
    await this.authPort.authorizeRequest(request);
  }

  listConfig() {
    return this.runtimePort.listConfig();
  }

  async publicSetupReadiness() {
    const configs = this.runtimePort.listConfig();
    const secrets = await this.runtimePort.listSecrets();
    const provider = String(configs.find((item) => item.key === "LLM_PROVIDER")?.value || "none").toLowerCase();
    const requiredSecretKey = {
      openai: "OPENAI_API_KEY",
      huggingface: "HUGGINGFACE_API_KEY",
      xai: "XAI_API_KEY",
    }[provider];
    const credentialConfigured = requiredSecretKey
      ? Boolean(secrets.find((item) => item.key === requiredSecretKey)?.configured)
      : true;

    return {
      draftGeneration: {
        provider,
        credentialRequired: Boolean(requiredSecretKey),
        credentialConfigured,
        ready: credentialConfigured,
      },
    };
  }

  updateConfig(key: unknown, value: unknown) {
    return this.runtimePort.updateConfig(String(key || ""), String(value ?? ""));
  }

  listSecrets() {
    return this.runtimePort.listSecrets();
  }

  async setSecret(key: unknown, value: unknown) {
    const normalizedKey = String(key || "");
    const normalizedValue = String(value ?? "");
    if (normalizedKey === "TWITTER_OAUTH2_CLIENT_ID" && !isValidXOAuthClientId(normalizedValue)) {
      throw createPlatformError(
        400,
        "invalid_x_client_id",
        "X OAuth2 client ID must be copied exactly as a visible ASCII value from the X Developer Console",
      );
    }
    return this.runtimePort.setSecret(normalizedKey, normalizedValue);
  }

  clearSecret(key: unknown) {
    return this.runtimePort.clearSecret(String(key || ""));
  }
}
