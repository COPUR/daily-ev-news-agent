import { MongoPipelineRunsRepository } from "../../infrastructure/mongodb/pipelineRunsRepository.js";
import { PipelineRunsQueryService } from "./service.js";

let singleton: PipelineRunsQueryService | null = null;

export function pipelineRunsQueryService(): PipelineRunsQueryService {
  if (!singleton) {
    singleton = new PipelineRunsQueryService(new MongoPipelineRunsRepository());
  }
  return singleton;
}

export { PipelineRunsQueryService };
export type { PipelineRunsQueryPort } from "./ports.js";
