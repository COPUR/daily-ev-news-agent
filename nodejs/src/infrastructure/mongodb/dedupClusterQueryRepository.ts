import mongoose from "mongoose";
import type { DedupClusterQueryPort } from "../../services/dedupEngine/ports.js";
import { DedupClusterModel } from "./models.js";

export class MongoDedupClusterQueryRepository implements DedupClusterQueryPort {
  async findClusterById(clusterId: string): Promise<Record<string, any> | null> {
    if (!mongoose.isValidObjectId(clusterId)) return null;
    return DedupClusterModel.findById(clusterId).lean() as Promise<Record<string, any> | null>;
  }
}
