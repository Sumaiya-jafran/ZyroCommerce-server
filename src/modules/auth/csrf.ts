import type { Request, Response } from 'express';

import { randomToken, safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { csrfCookieName, csrfCookieOptions, readCookie } from './cookies.js';

export const CSRF_HEADER = 'x-csrf-token';

export interface CsrfConfig {
  secure: boolean;
  /** Browser origins allowed to make state-changing requests (CORS_ORIGINS). */
  allowedOrigins: readonly string[];
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isUnsafeMethod(method: string): boolean {
  return UNSAFE.has(method.toUpperCase());
}

export function csrfError(): AppError {
  return new AppError(403, 'CSRF_FAILED', 'Security check failed. Refresh the page and try again.');
}

/**
 * Double-submit check for every state-changing request (PRD: CSRF protection on every
 * cookie-authenticated request). The token lives in an httpOnly cookie and is also sent in the
 * x-csrf-token header; the client learns it from GET /auth/csrf. A cross-site page can neither
 * read that response (CORS) nor set the cookie (host-only, __Host- prefix in production).
 * A browser Origin header outside the allowlist is rejected as well.
 */
export function assertCsrf(req: Request, config: CsrfConfig): void {
  const origin = req.get('origin');
  if (origin !== undefined && !config.allowedOrigins.includes(origin)) throw csrfError();

  const cookie = readCookie(req, csrfCookieName(config.secure));
  const header = req.get(CSRF_HEADER);
  if (cookie === undefined || header === undefined || !safeEqual(cookie, header)) {
    throw csrfError();
  }
}

/** Returns the caller's CSRF token, creating the cookie on first use. */
export function issueCsrfToken(req: Request, res: Response, secure: boolean): string {
  const name = csrfCookieName(secure);
  const existing = readCookie(req, name);
  if (existing !== undefined && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
  const token = randomToken();
  res.cookie(name, token, csrfCookieOptions(secure));
  return token;
}
