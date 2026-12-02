import type { RateRule } from '../../lib/rate-limit.js';
import type { SessionKind } from '../../generated/prisma/enums.js';

/**
 * Session lifetimes (PRD non-functional requirements; decisions.md A-10).
 * Access tokens are short-lived; refresh tokens rotate on every use and are stored as records.
 */
export interface SessionPolicy {
  accessTtlSeconds: number;
  /** The session ends after this long without a refresh. */
  idleSeconds: number;
  /** The session ends this long after sign-in, whatever the activity. */
  absoluteSeconds: number;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const SESSION_POLICY: Readonly<Record<SessionKind, SessionPolicy>> = {
  CUSTOMER: { accessTtlSeconds: 15 * MINUTE, idleSeconds: 30 * DAY, absoluteSeconds: 90 * DAY },
  ADMIN: { accessTtlSeconds: 5 * MINUTE, idleSeconds: 30 * MINUTE, absoluteSeconds: 12 * HOUR },
};

/** Email sign-in links (A-08). */
export const MAGIC_LINK_TTL_SECONDS = 15 * MINUTE;
/** Staff password reset links. The PRD caps this at 30 minutes. */
export const PASSWORD_RESET_TTL_SECONDS = 30 * MINUTE;
/** Google sign-in round trip. */
export const OAUTH_STATE_TTL_SECONDS = 10 * MINUTE;
/**
 * Two tabs can refresh at the same moment. A refresh token rotated less than this long ago is
 * answered with "retry" instead of being treated as stolen.
 */
export const ROTATION_GRACE_SECONDS = 20;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Rate limits (PRD: login, OTP or link requests). Values are assumptions, decisions.md A-35. */
export const RATE_RULES = {
  magicLinkPerEmail: { name: 'magic-link:email', limit: 5, windowSeconds: HOUR },
  magicLinkPerIp: { name: 'magic-link:ip', limit: 20, windowSeconds: HOUR },
  verifyPerIp: { name: 'verify:ip', limit: 30, windowSeconds: 15 * MINUTE },
  googlePerIp: { name: 'google:ip', limit: 30, windowSeconds: 15 * MINUTE },
  staffLoginPerIp: { name: 'staff-login:ip', limit: 20, windowSeconds: 15 * MINUTE },
  /** Failed passwords per account. Reaching it locks password sign-in for the rest of the window. */
  staffLoginFailuresPerEmail: {
    name: 'staff-login-fail:email',
    limit: 5,
    windowSeconds: 15 * MINUTE,
  },
  passwordResetPerEmail: { name: 'password-reset:email', limit: 3, windowSeconds: HOUR },
  passwordResetPerIp: { name: 'password-reset:ip', limit: 10, windowSeconds: HOUR },
  refreshPerIp: { name: 'refresh:ip', limit: 120, windowSeconds: MINUTE },
  cartWritePerIp: { name: 'cart-write:ip', limit: 120, windowSeconds: MINUTE },
  /** Coupon codes tried, to slow down guessing (A-102). */
  couponTryPerIp: { name: 'coupon-try:ip', limit: 20, windowSeconds: 15 * MINUTE },
  checkoutPerIp: { name: 'checkout:ip', limit: 10, windowSeconds: 10 * MINUTE },
  checkoutPerPhone: { name: 'checkout:phone', limit: 5, windowSeconds: HOUR },
  orderLookupPerIp: { name: 'order-lookup:ip', limit: 20, windowSeconds: 15 * MINUTE },
} as const satisfies Record<string, RateRule>;

/** Two-step sign-in (A-110). */
export const TWO_FACTOR_POLICY = {
  /** Time to type the code after a correct password. */
  challengeTtlSeconds: 5 * MINUTE,
  /** Wrong codes allowed on one challenge before the password must be typed again. */
  challengeAttempts: 5,
  /** A started set-up must be confirmed within this time. */
  setupTtlSeconds: 15 * MINUTE,
  recoveryCodeCount: 10,
} as const;

/** Wrong codes per account in 15 minutes, across challenges (A-110). */
export const TWO_FACTOR_FAILURES_PER_USER = {
  name: 'two-factor-fail:user',
  limit: 10,
  windowSeconds: 15 * MINUTE,
} as const satisfies RateRule;
