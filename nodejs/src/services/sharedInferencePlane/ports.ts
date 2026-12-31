import type {
  SharedInferenceAuditEntry,
  SharedInferencePlaneState,
} from "./types.js";

export interface SharedInferenceStateStorePort {
  getState(): Promise<SharedInferencePlaneState>;
  saveState(state: SharedInferencePlaneState): Promise<void>;
  appendAudit(entry: SharedInferenceAuditEntry): Promise<void>;
  listAudit(): Promise<SharedInferenceAuditEntry[]>;
}
