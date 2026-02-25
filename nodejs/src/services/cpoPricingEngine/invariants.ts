import type {
  CpoPolicy,
  CpoPolicyClause,
  CpoPolicyClauseKey,
  CpoPricingReviewResult,
} from "../cpoPricing/types.js";
import type { CpoInvariantViolation, FlatPolicyClause } from "./types.js";

const POLICY_KEY_ORDER: Array<Exclude<CpoPolicyClauseKey, "other">> = [
  "prereq",
  "penalty",
  "guest_pricing",
  "idle_parking",
  "reservation_no_show",
  "commercial_note",
];

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function pushClause(
  out: FlatPolicyClause[],
  clauseKey: CpoPolicyClauseKey,
  clause: CpoPolicyClause | undefined,
) {
  if (!clause) return;
  out.push({
    clauseKey,
    clause,
  });
}

export function flattenPolicyClauses(policy: CpoPolicy): FlatPolicyClause[] {
  const out: FlatPolicyClause[] = [];
  const clauses = policy?.clauses ?? {};

  for (const key of POLICY_KEY_ORDER) {
    pushClause(out, key, clauses[key]);
  }

  const others = Array.isArray(clauses.other) ? clauses.other : [];
  for (const clause of others) {
    if (!clause) continue;
    out.push({
      clauseKey: clause.key || "other",
      clause,
    });
  }

  return out;
}

export function validateCpoPricingReviewInvariants(
  review: CpoPricingReviewResult,
): CpoInvariantViolation[] {
  const violations: CpoInvariantViolation[] = [];
  const lines = Array.isArray(review.lines) ? review.lines : [];
  const clauses = flattenPolicyClauses(review.policy);

  if (!normalizeText(review.cpoKey)) {
    violations.push({
      code: "cpo_key_missing",
      severity: "error",
      message: "cpoKey must be non-empty.",
      path: "cpoKey",
    });
  }
  if (!normalizeText(review.cpoName)) {
    violations.push({
      code: "cpo_name_missing",
      severity: "error",
      message: "cpoName must be non-empty.",
      path: "cpoName",
    });
  }
  if (!normalizeText(review.pricingUrl)) {
    violations.push({
      code: "pricing_url_missing",
      severity: "error",
      message: "pricingUrl must be non-empty.",
      path: "pricingUrl",
    });
  }

  if (!lines.length) {
    violations.push({
      code: "no_tariff_lines",
      severity: "warning",
      message: "No tariff lines extracted for this review.",
      path: "lines",
    });
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const basePath = `lines[${index}]`;

    if (!normalizeText(line.categoryName)) {
      violations.push({
        code: "line_category_missing",
        severity: "error",
        message: "categoryName must be non-empty.",
        path: `${basePath}.categoryName`,
      });
    }
    if (!normalizeText(line.tariffCode)) {
      violations.push({
        code: "line_tariff_code_missing",
        severity: "error",
        message: "tariffCode must be non-empty.",
        path: `${basePath}.tariffCode`,
      });
    }
    if (!normalizeText(line.connectorLabel)) {
      violations.push({
        code: "line_connector_label_missing",
        severity: "error",
        message: "connectorLabel must be non-empty.",
        path: `${basePath}.connectorLabel`,
      });
    }
    if (!["ac", "dc", "other"].includes(line.connectorType)) {
      violations.push({
        code: "line_connector_type_invalid",
        severity: "error",
        message: "connectorType must be one of: ac, dc, other.",
        path: `${basePath}.connectorType`,
      });
    }
    if (!Number.isFinite(line.unitPriceTlPerKwh) || line.unitPriceTlPerKwh <= 0) {
      violations.push({
        code: "line_price_invalid",
        severity: "error",
        message: "unitPriceTlPerKwh must be a finite number greater than 0.",
        path: `${basePath}.unitPriceTlPerKwh`,
      });
    }
    if (line.currency !== "TRY") {
      violations.push({
        code: "line_currency_invalid",
        severity: "error",
        message: "currency must be TRY.",
        path: `${basePath}.currency`,
      });
    }
    if (line.unit !== "TL/kWh") {
      violations.push({
        code: "line_unit_invalid",
        severity: "error",
        message: "unit must be TL/kWh.",
        path: `${basePath}.unit`,
      });
    }

    if (
      line.powerKwMin !== null
      && line.powerKwMax !== null
      && Number.isFinite(line.powerKwMin)
      && Number.isFinite(line.powerKwMax)
      && line.powerKwMin > line.powerKwMax
    ) {
      violations.push({
        code: "line_power_band_invalid",
        severity: "warning",
        message: "powerKwMin should not be greater than powerKwMax.",
        path: `${basePath}.powerKwMin`,
      });
    }
  }

  const seenClauseKeys = new Set<string>();
  for (let index = 0; index < clauses.length; index += 1) {
    const clauseEntry = clauses[index];
    const basePath = `policy.clauses[${index}]`;
    const key = normalizeText(clauseEntry.clauseKey);
    const dedupeKey = `${key}|${normalizeText(clauseEntry.clause.title)}`;
    if (seenClauseKeys.has(dedupeKey)) {
      violations.push({
        code: "policy_clause_duplicate",
        severity: "warning",
        message: `Duplicate policy clause detected for key "${clauseEntry.clauseKey}".`,
        path: basePath,
      });
    } else {
      seenClauseKeys.add(dedupeKey);
    }

    if (!normalizeText(clauseEntry.clause.text)) {
      violations.push({
        code: "policy_clause_text_missing",
        severity: "warning",
        message: `Policy clause "${clauseEntry.clauseKey}" has empty text.`,
        path: `${basePath}.text`,
      });
    }
  }

  return violations;
}
