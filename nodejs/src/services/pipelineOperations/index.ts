import { MongoPipelineOperationsRepository } from "../../infrastructure/mongodb/pipelineOperationsRepository.js";
import { PipelineOperationsService } from "./service.js";

let singleton: PipelineOperationsService | null = null;

export function pipelineOperationsService(): PipelineOperationsService {
  if (!singleton) {
    singleton = new PipelineOperationsService(new MongoPipelineOperationsRepository());
  }
  return singleton;
}

export { PipelineOperationError, PipelineOperationsService } from "./service.js";
export type { PipelineOperationCommandInput, PipelineOperationPreviewInput } from "./service.js";
export * from "./types.js";
