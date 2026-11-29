/**
 * Order risk score (FR-15, A-17). Pure: the checkout service gathers the facts and passes them in.
 * A blocked phone or email never reaches scoring; checkout rejects it first.
 */
export const RISK_POINTS = {
  /** No earlier order from this phone. */
  NEW_PHONE: 20,
  /** Order total at or above the high-value setting. */
  HIGH_VALUE: 30,
  /** This is the 3rd or later order from this phone in 24 hours. */
  VELOCITY: 50,
  /** Earlier orders from this phone used a different name, or never this district. */
  DETAILS_MISMATCH: 20,
} as const;

/** Orders scoring this or more wait for a phone confirmation before they can be confirmed. */
export const PHONE_CONFIRM_THRESHOLD = 50;

export type RiskReason = keyof typeof RISK_POINTS;

export interface RiskFacts {
  /** Earlier orders from this phone (not counting this one). */
  previousOrders: number;
  /** Earlier orders from this phone in the last 24 hours. */
  previousOrdersLast24h: number;
  total: number;
  highValueThreshold: number | null;
  /** Earlier orders exist and none used this name (compared case-insensitively). */
  nameMismatch: boolean;
  /** Earlier orders exist and none went to this district. */
  districtMismatch: boolean;
}

export interface RiskResult {
  score: number;
  reasons: RiskReason[];
  needsPhoneConfirm: boolean;
}

export function assessRisk(facts: RiskFacts): RiskResult {
  const reasons: RiskReason[] = [];
  if (facts.previousOrders === 0) reasons.push('NEW_PHONE');
  if (facts.highValueThreshold !== null && facts.total >= facts.highValueThreshold) {
    reasons.push('HIGH_VALUE');
  }
  if (facts.previousOrdersLast24h >= 2) reasons.push('VELOCITY');
  if (facts.previousOrders > 0 && (facts.nameMismatch || facts.districtMismatch)) {
    reasons.push('DETAILS_MISMATCH');
  }
  const score = reasons.reduce((sum, reason) => sum + RISK_POINTS[reason], 0);
  return { score, reasons, needsPhoneConfirm: score >= PHONE_CONFIRM_THRESHOLD };
}
