import { prisma } from "../../db/client.js";
import { PrismaDedupArticleGateway } from "./prismaGateway.js";
import { DedupEngineNoSqlRepository } from "./repository.js";
import { DedupEngineService } from "./service.js";

export const dedupEngineService = new DedupEngineService(
  new PrismaDedupArticleGateway(prisma),
  new DedupEngineNoSqlRepository(),
);
