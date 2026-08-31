import type { Request } from "express";
import {
  authenticate,
  authorizeBearerToken,
  authorizeRequest,
  logout,
  tokenSessionPolicy,
} from "./internalAuth.js";
export type {
  InternalAuthAuthenticateResult,
  InternalAuthContext,
  InternalAuthTokenSessionPolicy,
} from "./internalAuth.js";
import type {
  InternalAuthAuthenticateResult,
  InternalAuthContext,
  InternalAuthTokenSessionPolicy,
} from "./internalAuth.js";

export interface InternalAuthBoundaryPort {
  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult>;
  authorizeRequest(request: Request): Promise<InternalAuthContext>;
  authorizeBearerToken(token: string): Promise<InternalAuthContext>;
  logout(request: Request): Promise<InternalAuthContext>;
  tokenSessionPolicy(): InternalAuthTokenSessionPolicy;
}

export class InternalAuthBoundaryAdapter implements InternalAuthBoundaryPort {
  authenticate(username: string, password: string, request?: Request): Promise<InternalAuthAuthenticateResult> {
    return authenticate(username, password, request);
  }

  authorizeRequest(request: Request): Promise<InternalAuthContext> {
    return authorizeRequest(request);
  }

  authorizeBearerToken(token: string): Promise<InternalAuthContext> {
    return authorizeBearerToken(token);
  }

  logout(request: Request): Promise<InternalAuthContext> {
    return logout(request);
  }

  tokenSessionPolicy(): InternalAuthTokenSessionPolicy {
    return tokenSessionPolicy();
  }
}

let singleton: InternalAuthBoundaryPort | null = null;

export function internalAuthBoundary(): InternalAuthBoundaryPort {
  if (!singleton) {
    singleton = new InternalAuthBoundaryAdapter();
  }
  return singleton;
}
