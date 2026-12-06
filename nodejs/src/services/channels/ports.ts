import type { InternalAuthRole } from "../internalAuthBoundary.js";

export const SUPPORTED_CHANNEL_PLATFORMS = ["x", "youtube", "tiktok", "instagram"] as const;
export type ChannelPlatform = (typeof SUPPORTED_CHANNEL_PLATFORMS)[number];
export type ChannelMode = "dry-run" | "live";

export type ChannelConfigRecord = {
  platform: ChannelPlatform;
  mode: ChannelMode;
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type ChannelModeAuditRecord = {
  auditId: string;
  channel: ChannelPlatform;
  fromMode: ChannelMode;
  toMode: ChannelMode;
  actor: string;
  role: InternalAuthRole;
  reason: string | null;
  occurredAt: string;
};

export interface ChannelModeRepositoryPort {
  listConfigs(): Promise<ChannelConfigRecord[]>;
  getConfig(platform: ChannelPlatform): Promise<ChannelConfigRecord | null>;
  switchModeWithAudit(args: {
    platform: ChannelPlatform;
    fromMode: ChannelMode;
    toMode: ChannelMode;
    expectedVersion: number | null;
    actor: string;
    role: InternalAuthRole;
    reason: string | null;
    now: Date;
  }): Promise<{ channel: ChannelConfigRecord; audit: ChannelModeAuditRecord }>;
}
