import type { Request } from "express";
import { InternalAuthBoundaryAdapter } from "../internalAuthBoundary.js";
import { clearSecret, listConfig, listSecrets, setSecret, updateConfig } from "../runtimeAdmin.js";
import { dispatchSchedulerJobNow, listSchedulerJobs, schedulerStatus, updateSchedulerJob } from "../scheduler.js";
import type { PlatformAdminAuthPort, PlatformAdminRuntimePort, PlatformAdminSchedulerPort } from "./ports.js";

export class PlatformAdminAuthAdapter implements PlatformAdminAuthPort {
  private readonly authBoundary = new InternalAuthBoundaryAdapter();

  authenticate(username: string, password: string, request?: Request) {
    return this.authBoundary.authenticate(username, password, request);
  }

  authorizeRequest(request: Request) {
    return this.authBoundary.authorizeRequest(request);
  }

  logout(request: Request) {
    return this.authBoundary.logout(request);
  }

  tokenSessionPolicy() {
    return this.authBoundary.tokenSessionPolicy();
  }
}

export class PlatformAdminSchedulerAdapter implements PlatformAdminSchedulerPort {
  schedulerStatus() {
    return schedulerStatus();
  }

  listSchedulerJobs() {
    return listSchedulerJobs();
  }

  updateSchedulerJob(
    jobId: "daily_pipeline" | "cpo_sources_hourly",
    patch: {
      expression?: string;
      enabled?: boolean;
    },
  ) {
    return updateSchedulerJob(jobId, patch);
  }

  dispatchSchedulerJob(jobId: "daily_pipeline" | "cpo_sources_hourly") {
    return dispatchSchedulerJobNow(jobId);
  }
}

export class PlatformAdminRuntimeAdapter implements PlatformAdminRuntimePort {
  listConfig() {
    return listConfig();
  }

  updateConfig(key: string, value: string) {
    return updateConfig(key, value);
  }

  listSecrets() {
    return listSecrets();
  }

  setSecret(key: string, value: string) {
    return setSecret(key, value);
  }

  clearSecret(key: string) {
    return clearSecret(key);
  }
}
