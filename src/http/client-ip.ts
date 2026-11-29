import type { Request } from 'express';

/** The caller's IP as resolved by Express's trust-proxy setting. Used only as a rate-limit key, never logged. */
export function clientIp(req: Request): string {
  return req.ip ?? 'unknown';
}

export function requestId(req: Request): string | undefined {
  return typeof req.id === 'string' ? req.id : undefined;
}
