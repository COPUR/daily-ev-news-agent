import type { Request } from "express";
import type {
  InternalAuthAuthenticateResult,
  InternalAuthBoundaryPort,
  InternalAuthContext,
  InternalAuthTokenSessionPolicy,
} from "../internalAuthBoundary.js";
import type { SchedulerJobExecutionResult, SchedulerJobId, SchedulerJobStatus } from "../scheduler.js";

export interface PlatformAdminAuthPort
  extends Pick<InternalAuthBoundaryPort, "authenticate" | "authorizeRequest" | "logout" | "tokenSessionPolicy"> {
  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult>;
  authorizeRequest(request: Request): Promise<InternalAuthContext>;
  logout(request: Request): Promise<InternalAuthContext>;
  tokenSessionPolicy(): InternalAuthTokenSessionPolicy;
}

export interface PlatformAdminSchedulerPort {
  schedulerStatus(): {
    running: boolean;
    expression: string;
    timezone: string;
    startedAt: string | null;
    hourUtc: number;
    minuteUtc: number;
    jobs: SchedulerJobStatus[];
  };
  listSchedulerJobs(): SchedulerJobStatus[];
  updateSchedulerJob(
    jobId: SchedulerJobId,
    patch: {
      expression?: string;
      enabled?: boolean;
    },
  ): SchedulerJobStatus;
  dispatchSchedulerJob(jobId: SchedulerJobId): Promise<SchedulerJobExecutionResult>;
}

export interface PlatformAdminRuntimePort {
  listConfig(): Array<{
    key: string;
    value: string;
    valueType: "string" | "int" | "float" | "bool";
    description: string;
    choices: string[] | null;
  }>;
  updateConfig(key: string, value: string): {
    key: string;
    value: string;
    valueType: "string" | "int" | "float" | "bool";
    description: string;
    choices: string[] | null;
  };
  listSecrets(): Promise<Array<{ key: string; configured: boolean; maskedPreview: string | null }>>;
  setSecret(key: string, value: string): Promise<{ key: string; configured: boolean; maskedPreview: string | null }>;
  clearSecret(key: string): Promise<{ key: string; configured: boolean; maskedPreview: string | null }>;
}
