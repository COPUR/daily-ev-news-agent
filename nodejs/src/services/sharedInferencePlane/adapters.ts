import type { SharedInferenceStateStorePort } from "./ports.js";
import type {
  SharedInferenceAuditEntry,
  SharedInferencePlaneState,
} from "./types.js";

function cloneState(state: SharedInferencePlaneState): SharedInferencePlaneState {
  return structuredClone(state);
}

export function createInitialSharedInferenceState(): SharedInferencePlaneState {
  return {
    status: "deferred",
    activeConfig: null,
    lastVerdict: null,
    admittedMeasurementIds: [],
    verdictsByIdempotencyKey: {},
  };
}

export function createInMemorySharedInferenceStateStore(
  initialState: SharedInferencePlaneState = createInitialSharedInferenceState(),
): SharedInferenceStateStorePort {
  let state = cloneState(initialState);
  const audit: SharedInferenceAuditEntry[] = [];

  return {
    async getState() {
      return cloneState(state);
    },
    async saveState(nextState) {
      state = cloneState(nextState);
    },
    async appendAudit(entry) {
      audit.push(structuredClone(entry));
    },
    async listAudit() {
      return audit.map((entry) => structuredClone(entry));
    },
  };
}
