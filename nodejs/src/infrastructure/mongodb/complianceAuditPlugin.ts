/**
 * RULE-SEC-10: Global Mongoose Compliance Audit Hook & Unauthorized-Access Logger.
 * Traces data mutations and unauthorized (401/403) access events for GDPR, HIPAA, and SOC 2 compliance.
 */
import type { Schema } from "mongoose";
import { logger } from "../../utils/logger.js";

export interface ComplianceAuditEvent {
  ruleId: "RULE-SEC-10";
  category: "data_mutation" | "unauthorized_access";
  action: string;
  collection?: string;
  actor?: string;
  tenantId?: string | null;
  statusCode?: number;
  reason?: string;
  timestamp: string;
}

const auditBuffer: ComplianceAuditEvent[] = [];

export function getComplianceAuditBuffer(): readonly ComplianceAuditEvent[] {
  return auditBuffer;
}

export function clearComplianceAuditBuffer(): void {
  auditBuffer.length = 0;
}

export function recordComplianceAuditEvent(event: Omit<ComplianceAuditEvent, "ruleId" | "timestamp">): ComplianceAuditEvent {
  const fullEvent: ComplianceAuditEvent = {
    ruleId: "RULE-SEC-10",
    ...event,
    timestamp: new Date().toISOString(),
  };
  auditBuffer.push(fullEvent);
  if (auditBuffer.length > 500) {
    auditBuffer.shift();
  }
  logger.info(fullEvent, "compliance_audit_event");
  return fullEvent;
}

export function logUnauthorizedAccess(params: {
  action: string;
  actor?: string;
  tenantId?: string | null;
  statusCode: 401 | 403;
  reason: string;
}): ComplianceAuditEvent {
  return recordComplianceAuditEvent({
    category: "unauthorized_access",
    action: params.action,
    actor: params.actor || "anonymous",
    tenantId: params.tenantId ?? null,
    statusCode: params.statusCode,
    reason: params.reason,
  });
}

export function complianceAuditPlugin(schema: Schema): void {
  const mutationHooks = [
    "save",
    "updateOne",
    "updateMany",
    "findOneAndUpdate",
    "deleteOne",
    "deleteMany",
    "findOneAndDelete",
  ] as const;

  for (const hook of mutationHooks) {
    schema.post(hook as any, function (this: any) {
      const collection =
        this?.constructor?.collection?.name ||
        this?.model?.collection?.name ||
        "unknown";
      recordComplianceAuditEvent({
        category: "data_mutation",
        action: hook,
        collection,
      });
    });
  }
}

export function registerComplianceAuditPlugin(mongooseInstance: {
  plugin: (fn: (schema: Schema) => void) => unknown;
  plugins?: Array<[unknown, unknown]>;
}): void {
  if (Array.isArray(mongooseInstance.plugins) && mongooseInstance.plugins.some(([fn]) => fn === complianceAuditPlugin)) {
    return;
  }
  mongooseInstance.plugin(complianceAuditPlugin);
}
