import type { LlmGatewayPort } from "../llmGateway/index.js";
import type { AdvisorySemanticReviewReport } from "./contracts.js";

export type AdvisorySemanticReviewGatewayPort = Pick<LlmGatewayPort, "executeTask">;

export interface AdvisorySemanticReviewStorePort {
  findByInputHash(inputSha256: string): Promise<AdvisorySemanticReviewReport | null>;
  saveReport(report: AdvisorySemanticReviewReport): Promise<void>;
}
