import pino from "pino";
import { env } from "../config/env.js";

export const logger = pino({
  level: env.LOG_LEVEL_RESOLVED,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
});
