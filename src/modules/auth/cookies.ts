import type { CookieOptions, Request, Response } from 'express';

import type { SessionKind } from '../../generated/prisma/enums.js';

/**
 * Cookie names and attributes. In production (secure) the names carry the __Host- or __Secure-
 * prefix, so a sibling subdomain cannot plant or overwrite them. Session cookies are httpOnly
 * and SameSite=Strict: only the storefront's own fetch calls ever send them.
 */
export interface CookieNames {
  access: string;
  refresh: string;
  /** The refresh cookie is sent only to the refresh and logout routes. */
  refreshPath: string;
}

export function sessionCookieNames(kind: SessionKind, secure: boolean): CookieNames {
  const base = kind === 'ADMIN' ? 'zc_admin' : 'zc';
  return {
    access: secure ? `__Host-${base}_at` : `${base}_at`,
    refresh: secure ? `__Secure-${base}_rt` : `${base}_rt`,
    refreshPath: kind === 'ADMIN' ? '/admin/auth' : '/auth',
  };
}

export function csrfCookieName(secure: boolean): string {
  return secure ? '__Host-zc_csrf' : 'zc_csrf';
}

export function oauthCookieName(secure: boolean): string {
  return secure ? '__Secure-zc_oauth' : 'zc_oauth';
}

export const OAUTH_COOKIE_PATH = '/auth/google';

function base(secure: boolean, path: string, maxAgeMs?: number): CookieOptions {
  const options: CookieOptions = { httpOnly: true, secure, sameSite: 'strict', path };
  if (maxAgeMs !== undefined) options.maxAge = maxAgeMs;
  return options;
}

export interface SessionCookieValues {
  accessToken: string;
  refreshToken: string;
  /** The session's absolute end. Both cookies live until then; the access token inside expires sooner. */
  expiresAt: Date;
}

export function setSessionCookies(
  res: Response,
  kind: SessionKind,
  secure: boolean,
  values: SessionCookieValues,
  now: Date,
): void {
  const names = sessionCookieNames(kind, secure);
  const maxAge = Math.max(0, values.expiresAt.getTime() - now.getTime());
  // The access cookie outlives its token on purpose: an expired token tells the client to refresh.
  res.cookie(names.access, values.accessToken, base(secure, '/', maxAge));
  res.cookie(names.refresh, values.refreshToken, base(secure, names.refreshPath, maxAge));
}

export function clearSessionCookies(res: Response, kind: SessionKind, secure: boolean): void {
  const names = sessionCookieNames(kind, secure);
  res.clearCookie(names.access, base(secure, '/'));
  res.clearCookie(names.refresh, base(secure, names.refreshPath));
}

export function csrfCookieOptions(secure: boolean): CookieOptions {
  return base(secure, '/');
}

export function oauthCookieOptions(secure: boolean, maxAgeMs?: number): CookieOptions {
  // Lax, not Strict: the browser must send it on the top-level redirect back from Google.
  return { ...base(secure, OAUTH_COOKIE_PATH, maxAgeMs), sameSite: 'lax' };
}

export function readCookie(req: Request, name: string): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const value = cookies?.[name];
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 ? value : undefined;
}

/** Guest cart cookie: a random token whose hash finds the cart (src/modules/cart). */
export function cartCookieName(secure: boolean): string {
  return secure ? '__Host-zc_cart' : 'zc_cart';
}

export function cartCookieOptions(secure: boolean, maxAgeMs?: number): CookieOptions {
  return base(secure, '/', maxAgeMs);
}
