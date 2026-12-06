import type { InternalAuthRole } from "../internalAuthBoundary.js";
import {
  SUPPORTED_CHANNEL_PLATFORMS,
  type ChannelConfigRecord,
  type ChannelMode,
  type ChannelModeAuditRecord,
  type ChannelModeRepositoryPort,
  type ChannelPlatform,
} from "./ports.js";

export class ChannelModeError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ChannelModeError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isSupportedChannelPlatform(value: string): value is ChannelPlatform {
  return (SUPPORTED_CHANNEL_PLATFORMS as readonly string[]).includes(value);
}

export class ChannelModeService {
  constructor(
    private readonly repository: ChannelModeRepositoryPort,
    private readonly options: {
      liveEnabled: () => boolean;
      defaultXMode?: () => ChannelMode;
      now?: () => Date;
    },
  ) {}

  private defaultRecord(platform: ChannelPlatform): ChannelConfigRecord {
    const requestedX = platform === "x" && this.options.defaultXMode ? this.options.defaultXMode() : "dry-run";
    const safeMode: ChannelMode = requestedX === "live" && this.options.liveEnabled() ? "live" : "dry-run";
    return {
      platform,
      mode: safeMode,
      version: 0,
      updatedBy: null,
      updatedAt: null,
    };
  }

  private effectiveRecord(record: ChannelConfigRecord | null, platform: ChannelPlatform): ChannelConfigRecord {
    if (!record) return this.defaultRecord(platform);
    // Fail closed to dry-run if environment prohibits live publishing.
    if (record.mode === "live" && !this.options.liveEnabled()) {
      return { ...record, mode: "dry-run" };
    }
    return record;
  }

  async listChannels(): Promise<ChannelConfigRecord[]> {
    const existing = await this.repository.listConfigs();
    const byPlatform = new Map(existing.map((row) => [row.platform, row]));
    return SUPPORTED_CHANNEL_PLATFORMS.map((platform) =>
      this.effectiveRecord(byPlatform.get(platform) ?? null, platform),
    );
  }

  async getChannelMode(platform: ChannelPlatform): Promise<ChannelMode> {
    const row = await this.repository.getConfig(platform);
    return this.effectiveRecord(row, platform).mode;
  }

  async switchChannelMode(args: {
    platformRaw: string;
    modeRaw: string;
    actor: string;
    role: InternalAuthRole;
    reason?: string | null;
  }): Promise<{ channel: ChannelConfigRecord; audit: ChannelModeAuditRecord | null; unchanged?: boolean }> {
    const platform = String(args.platformRaw || "").trim().toLowerCase();
    if (!isSupportedChannelPlatform(platform)) {
      throw new ChannelModeError(400, "invalid_channel_platform", `Unsupported channel platform: ${platform || "<empty>"}`);
    }
    const targetMode = String(args.modeRaw || "").trim().toLowerCase();
    if (targetMode !== "dry-run" && targetMode !== "live") {
      throw new ChannelModeError(400, "invalid_channel_mode", "mode must be 'dry-run' or 'live'");
    }
    if (args.role !== "owner") {
      throw new ChannelModeError(403, "owner_role_required", "Only the owner role can switch a channel mode");
    }
    if (targetMode === "live" && !this.options.liveEnabled()) {
      throw new ChannelModeError(403, "channel_live_disabled", "Live channel switching requires PUBLISHER_LIVE_ENABLED=true");
    }

    const currentRow = await this.repository.getConfig(platform);
    const currentEffective = this.effectiveRecord(currentRow, platform);
    if (currentRow && currentEffective.mode === targetMode) {
      return { channel: currentEffective, audit: null, unchanged: true };
    }

    const now = this.options.now ? this.options.now() : new Date();
    const cleanActor = String(args.actor || "").trim().slice(0, 128);
    if (!cleanActor) {
      throw new ChannelModeError(400, "actor_required", "Authenticated actor identity is required");
    }
    const cleanReason = args.reason ? String(args.reason).trim().slice(0, 300) : null;
    const result = await this.repository.switchModeWithAudit({
      platform,
      fromMode: currentEffective.mode,
      toMode: targetMode,
      expectedVersion: currentRow ? currentRow.version : null,
      actor: cleanActor,
      role: args.role,
      reason: cleanReason,
      now,
    });
    return result;
  }
}
