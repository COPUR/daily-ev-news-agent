export type CpoPriceSourceType = "official" | "aggregator";
export type CpoConnectorType = "ac" | "dc" | "other";
export type CpoPolicyClauseKey =
  | "prereq"
  | "penalty"
  | "guest_pricing"
  | "idle_parking"
  | "reservation_no_show"
  | "commercial_note"
  | "other";

export interface CpoTimedFeeStep {
  afterMinutes: number;
  feeTl: number;
}

export interface CpoTariffLine {
  categoryName: string;
  tariffCode: string;
  connectorLabel: string;
  connectorType: CpoConnectorType;
  unitPriceTlPerKwh: number;
  powerKwMin: number | null;
  powerKwMax: number | null;
  currency: "TRY";
  unit: "TL/kWh";
}

export interface CpoFeePolicy {
  guestDepositTl: number | null;
  guestTariffTlPerKwh: number | null;
  idleFeeTlPerMinute: number | null;
  idleGraceMinutes: number | null;
  idleFeeSteps: CpoTimedFeeStep[];
  reservationNoShowAcTl: number | null;
  reservationNoShowDcTl: number | null;
}

export interface CpoPolicyClause {
  key: CpoPolicyClauseKey;
  title: string;
  text: string;
  attributes?: Record<string, unknown>;
}

export interface CpoPolicy {
  clauses: {
    prereq?: CpoPolicyClause;
    penalty?: CpoPolicyClause;
    guest_pricing?: CpoPolicyClause;
    idle_parking?: CpoPolicyClause;
    reservation_no_show?: CpoPolicyClause;
    commercial_note?: CpoPolicyClause;
    other?: CpoPolicyClause[];
  };
}

export interface CpoPricingReviewResult {
  cpoKey: string;
  cpoName: string;
  sourceType: CpoPriceSourceType;
  pricingUrl: string;
  fetchedAt: string;
  sourceUpdatedAt: string | null;
  lines: CpoTariffLine[];
  policy: CpoPolicy;
  notes: string[];
  warnings: string[];
}
