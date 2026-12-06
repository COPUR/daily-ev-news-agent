import { randomUUID } from "node:crypto";
import { ChannelConfigModel, ChannelModeAuditModel } from "./models.js";
import type {
  ChannelConfigRecord,
  ChannelMode,
  ChannelModeAuditRecord,
  ChannelModeRepositoryPort,
  ChannelPlatform,
} from "../../services/channels/ports.js";
import type { InternalAuthRole } from "../../services/internalAuthBoundary.js";

function toConfigRecord(doc: Record<string, any>): ChannelConfigRecord {
  return {
    platform: String(doc._id) as ChannelPlatform,
    mode: String(doc.mode || "dry-run") === "live" ? "live" : "dry-run",
    version: Number(doc.version ?? 0),
    updatedBy: doc.updatedBy ? String(doc.updatedBy) : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

export class MongoChannelModeRepository implements ChannelModeRepositoryPort {
  async listConfigs(): Promise<ChannelConfigRecord[]> {
    const rows = await ChannelConfigModel.find({}).lean() as Array<Record<string, any>>;
    return rows.map(toConfigRecord);
  }

  async getConfig(platform: ChannelPlatform): Promise<ChannelConfigRecord | null> {
    const row = await ChannelConfigModel.findById(platform).lean() as Record<string, any> | null;
    return row ? toConfigRecord(row) : null;
  }

  async switchModeWithAudit(args: {
    platform: ChannelPlatform;
    fromMode: ChannelMode;
    toMode: ChannelMode;
    expectedVersion: number | null;
    actor: string;
    role: InternalAuthRole;
    reason: string | null;
    now: Date;
  }): Promise<{ channel: ChannelConfigRecord; audit: ChannelModeAuditRecord }> {
    let updatedRow: Record<string, any> | null = null;
    if (args.expectedVersion === null) {
      updatedRow = await ChannelConfigModel.findOneAndUpdate(
        { _id: args.platform },
        {
          $setOnInsert: { _id: args.platform },
          $set: {
            mode: args.toMode,
            version: 1,
            updatedBy: args.actor,
            updatedAt: args.now,
          },
        },
        { upsert: true, returnDocument: "after" },
      ).lean() as Record<string, any> | null;
    } else {
      updatedRow = await ChannelConfigModel.findOneAndUpdate(
        { _id: args.platform, version: args.expectedVersion },
        {
          $set: {
            mode: args.toMode,
            updatedBy: args.actor,
            updatedAt: args.now,
          },
          $inc: { version: 1 },
        },
        { returnDocument: "after" },
      ).lean() as Record<string, any> | null;
    }

    if (!updatedRow) {
      const conflictError = new Error(`Channel '${args.platform}' mode changed concurrently`) as Error & {
        statusCode: number;
        code: string;
      };
      conflictError.statusCode = 409;
      conflictError.code = "channel_mode_conflict";
      throw conflictError;
    }

    const auditDoc = {
      auditId: randomUUID(),
      channel: args.platform,
      fromMode: args.fromMode,
      toMode: args.toMode,
      actor: args.actor,
      role: args.role,
      reason: args.reason,
      occurredAt: args.now,
    };
    await ChannelModeAuditModel.create(auditDoc);

    return {
      channel: toConfigRecord(updatedRow),
      audit: {
        ...auditDoc,
        occurredAt: args.now.toISOString(),
      },
    };
  }
}
