import type { IncomingMessage } from 'node:http';

/**
 * Exact request bytes for webhook routes, kept so signatures can be checked against what the
 * sender signed (the parsed JSON may differ in spacing). Only /webhooks/ requests are kept.
 */
const bodies = new WeakMap<IncomingMessage, Buffer>();

export function keepRawBody(req: IncomingMessage, _res: unknown, buf: Buffer): void {
  if (req.url?.startsWith('/webhooks/')) bodies.set(req, Buffer.from(buf));
}

export function rawBodyOf(req: IncomingMessage): Buffer | undefined {
  return bodies.get(req);
}
