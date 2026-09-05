export type McpRpcId = string | number;

export type McpResponseAuthorization = Readonly<{
  principal: string;
  scopes: readonly string[];
  expiresAtMs: number;
}>;

type AuthorizationRequirement = McpResponseAuthorization & Readonly<{
  relatedInboundRequestKey: string | null;
}>;

export type McpResponseAuthorizationDenial = Readonly<{
  reason: "unknown_response" | "authorization_expired" | "authorization_mismatch" | "request_id_conflict";
  status: 400 | 401 | 403;
  message: string;
}>;

type JsonRpcMessage = Record<string, unknown>;

function rpcIdKey(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return `n:${value}`;
  if (typeof value === "string" && value.length > 0 && value.length <= 256) return `s:${value}`;
  return null;
}

function messages(body: unknown): JsonRpcMessage[] {
  const values = Array.isArray(body) ? body : [body];
  return values.filter((value): value is JsonRpcMessage => Boolean(value) && typeof value === "object");
}

function isRequest(message: JsonRpcMessage): boolean {
  return typeof message.method === "string" && Object.hasOwn(message, "id") && message.id !== null;
}

function isResponse(message: JsonRpcMessage): boolean {
  return typeof message.method !== "string"
    && Object.hasOwn(message, "id")
    && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"));
}

type AuthorizationTarget = Readonly<{ key: string; space: "inbound" | "outbound" }>;

function authorizationTarget(message: JsonRpcMessage): AuthorizationTarget | null {
  const responseKey = isResponse(message) ? rpcIdKey(message.id) : null;
  if (responseKey) return { key: responseKey, space: "outbound" };
  if (message.method !== "notifications/cancelled" && message.method !== "notifications/progress") return null;
  const params = message.params;
  if (!params || typeof params !== "object") return null;
  const key = rpcIdKey(
    message.method === "notifications/cancelled"
      ? (params as Record<string, unknown>).requestId
      : (params as Record<string, unknown>).progressToken,
  );
  if (!key) return null;
  // A peer cancels requests that it originally sent, while progress is for a
  // request that it is currently serving. The two JSON-RPC ID spaces may use
  // the same numeric value and therefore must never be merged.
  return {
    key,
    space: message.method === "notifications/cancelled" ? "inbound" : "outbound",
  };
}

function frozenAuthorization(
  authorization: McpResponseAuthorization,
  relatedInboundRequestKey: string | null,
): AuthorizationRequirement {
  return Object.freeze({
    principal: authorization.principal,
    scopes: Object.freeze([...new Set(authorization.scopes)].sort()),
    expiresAtMs: authorization.expiresAtMs,
    relatedInboundRequestKey,
  });
}

function permits(
  requirement: AuthorizationRequirement,
  authorization: McpResponseAuthorization,
  nowMs: number,
): McpResponseAuthorizationDenial | null {
  if (nowMs >= requirement.expiresAtMs) {
    return {
      reason: "authorization_expired",
      status: 401,
      message: "Unauthorized: authorization for the related MCP request has expired",
    };
  }
  const presentedScopes = new Set(authorization.scopes);
  if (
    authorization.principal !== requirement.principal
    || requirement.scopes.some((scope) => !presentedScopes.has(scope))
  ) {
    return {
      reason: "authorization_mismatch",
      status: 403,
      message: "Forbidden: MCP response authorization does not match the related request",
    };
  }
  return null;
}

/**
 * Binds each server-to-client JSON-RPC request to the authorization that
 * initiated it. Streamable HTTP sessions can accept refreshed, narrower access
 * tokens, so a session identifier alone is not a response capability.
 */
export class McpResponseAuthorizationGuard {
  private readonly inboundRequests = new Map<string, AuthorizationRequirement>();
  private readonly outboundRequests = new Map<string, AuthorizationRequirement>();

  authorizeAndTrackIncoming(
    body: unknown,
    authorization: McpResponseAuthorization,
    nowMs: number,
  ): McpResponseAuthorizationDenial | null {
    const incoming = messages(body);
    const targets = incoming
      .map((message) => ({ message, target: authorizationTarget(message) }))
      .filter((entry): entry is { message: JsonRpcMessage; target: AuthorizationTarget } => Boolean(entry.target));

    const incomingRequestKeys = new Set<string>();
    for (const message of incoming) {
      if (!isRequest(message)) continue;
      const key = rpcIdKey(message.id);
      if (!key || this.inboundRequests.has(key) || incomingRequestKeys.has(key)) {
        return {
          reason: "request_id_conflict",
          status: 400,
          message: "Bad Request: MCP request ID is invalid or already active",
        };
      }
      incomingRequestKeys.add(key);
    }

    if (incoming.some((message) => isResponse(message) && !authorizationTarget(message))) {
      return {
        reason: "unknown_response",
        status: 400,
        message: "Bad Request: MCP response does not match a pending request",
      };
    }

    // Validate the whole batch before consuming any capability.
    for (const { target } of targets) {
      const requirements = target.space === "outbound" ? this.outboundRequests : this.inboundRequests;
      const requirement = requirements.get(target.key);
      if (!requirement) {
        return {
          reason: "unknown_response",
          status: 400,
          message: "Bad Request: MCP response does not match a pending request",
        };
      }
      const denial = permits(requirement, authorization, nowMs);
      if (denial) return denial;
    }

    for (const { message, target } of targets) {
      // Results/errors consume a server-issued response capability. Progress is
      // repeatable; cancellation consumes whichever request it targets.
      if (message && (isResponse(message) || message.method === "notifications/cancelled")) {
        const requests = target.space === "outbound" ? this.outboundRequests : this.inboundRequests;
        requests.delete(target.key);
      }
    }

    for (const message of incoming) {
      if (!isRequest(message)) continue;
      const key = rpcIdKey(message.id);
      if (!key) continue;
      this.inboundRequests.set(key, frozenAuthorization(authorization, null));
    }
    return null;
  }

  trackOutgoing(message: unknown, relatedRequestId: unknown): (() => void) | null {
    if (!message || typeof message !== "object") return null;
    const record = message as JsonRpcMessage;
    if (!isRequest(record)) return null;
    const outboundKey = rpcIdKey(record.id);
    if (!outboundKey) throw new Error("MCP server request ID is invalid");
    const relatedKey = rpcIdKey(relatedRequestId);
    const related = relatedKey ? this.inboundRequests.get(relatedKey) : undefined;
    if (!related) throw new Error("MCP server request is not bound to an authorized client request");
    if (this.outboundRequests.has(outboundKey)) throw new Error("MCP server request ID is already active");
    this.outboundRequests.set(outboundKey, frozenAuthorization(related, relatedKey));
    return () => this.outboundRequests.delete(outboundKey);
  }

  trackOutgoingCompletion(message: unknown): void {
    if (!message || typeof message !== "object") return;
    const record = message as JsonRpcMessage;
    if (isResponse(record)) {
      const inboundKey = rpcIdKey(record.id);
      if (inboundKey) {
        this.inboundRequests.delete(inboundKey);
        for (const [outboundKey, requirement] of this.outboundRequests) {
          if (requirement.relatedInboundRequestKey === inboundKey) this.outboundRequests.delete(outboundKey);
        }
      }
      return;
    }
    if (record.method === "notifications/cancelled") {
      const target = authorizationTarget(record);
      if (target) this.outboundRequests.delete(target.key);
    }
  }

  clear(): void {
    this.inboundRequests.clear();
    this.outboundRequests.clear();
  }
}
