import { MongoLocalLlmWorkspaceRepository } from "../../infrastructure/mongodb/localLlmWorkspaceRepository.js";
import { LocalLlmWorkspaceError, LocalLlmWorkspaceService } from "./service.js";

let singleton: LocalLlmWorkspaceService | null = null;

export function localLlmWorkspaceService(): LocalLlmWorkspaceService {
  if (!singleton) {
    singleton = new LocalLlmWorkspaceService(new MongoLocalLlmWorkspaceRepository());
  }
  return singleton;
}

export { LocalLlmWorkspaceError, LocalLlmWorkspaceService };
export type { LocalLlmWorkspaceRepositoryPort } from "./ports.js";
