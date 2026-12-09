import type { Request } from "express";
import { MongoInternalAuthTokenRepository } from "../infrastructure/mongodb/internalAuthTokenRepository.js";
import { MongoInternalAuthAttemptRepository } from "../infrastructure/mongodb/internalAuthAttemptRepository.js";
import { InternalAuthApplicationService } from "./internalAuth.js";
export type {
  InternalAuthAuthenticateResult,
  InternalAuthContext,
  InternalAuthRole,
  InternalAuthTokenSessionPolicy,
} from "./internalAuth.js";
import type {
  InternalAuthAuthenticateResult,
  InternalAuthContext,
  InternalAuthTokenSessionPolicy,
} from "./internalAuth.js";

export interface InternalAuthBoundaryPort {
  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult>;
  authenticatePasskeySubject(username: string, request: Request): Promise<InternalAuthAuthenticateResult>;
  authorizeRequest(request: Request): Promise<InternalAuthContext>;
  authorizeBearerToken(token: string): Promise<InternalAuthContext>;
  logout(request: Request): Promise<InternalAuthContext>;
  tokenSessionPolicy(): InternalAuthTokenSessionPolicy;
}

export class InternalAuthBoundaryAdapter implements InternalAuthBoundaryPort {
  private readonly service: InternalAuthApplicationService;

  constructor(service = new InternalAuthApplicationService(
    new MongoInternalAuthTokenRepository(),
    new MongoInternalAuthAttemptRepository(),
  )) {
    this.service = service;
  }

  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult> {
    return this.service.authenticate(username, password, request);
  }

  authenticatePasskeySubject(username: string, request: Request): Promise<InternalAuthAuthenticateResult> {
    return this.service.authenticatePasskeySubject(username, request);
  }

  authorizeRequest(request: Request): Promise<InternalAuthContext> {
    return this.service.authorizeRequest(request);
  }

  authorizeBearerToken(token: string): Promise<InternalAuthContext> {
    return this.service.authorizeBearerToken(token);
  }

  logout(request: Request): Promise<InternalAuthContext> {
    return this.service.logout(request);
  }

  tokenSessionPolicy(): InternalAuthTokenSessionPolicy {
    return this.service.tokenSessionPolicy();
  }
}

let singleton: InternalAuthBoundaryPort | null = null;

export function internalAuthBoundary(): InternalAuthBoundaryPort {
  if (!singleton) {
    singleton = new InternalAuthBoundaryAdapter();
  }
  return singleton;
}
