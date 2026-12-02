import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { pinoHttp } from 'pino-http';

import type { Logger } from '../lib/logger.js';

const INCOMING_ID = /^[A-Za-z0-9-]{8,64}$/;

export const REQUEST_ID_HEADER = 'x-request-id';

/** Keeps a well-formed incoming request ID (from a proxy) or creates one, and echoes it back. */
export function resolveRequestId(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers[REQUEST_ID_HEADER];
  const id = typeof incoming === 'string' && INCOMING_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

/** Path without the query string, which can hold tokens or phone numbers. */
export function safePath(url: string | undefined): string {
  return (url ?? '').split('?')[0] ?? '';
}

/**
 * One log line per request: method, path, status, duration and request ID.
 * No headers, query strings, bodies or IP addresses (PRD: request logs without personal data).
 */
export function createRequestLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: resolveRequestId,
    quietReqLogger: true,
    wrapSerializers: false,
    serializers: {
      req: (req: IncomingMessage & { id?: unknown }) => ({
        id: req.id,
        method: req.method,
        path: safePath(req.url),
      }),
      res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
    },
    customLogLevel: (_req, res, error) => {
      if (error || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    // A 500 line carries the real cause (the error handler sets res.err), not only the status.
    // Plain values, so the log redaction never walks the raw response object.
    customErrorObject: (_req, res, error, value: Record<string, unknown>) => ({
      ...value,
      res: { statusCode: res.statusCode },
      err: { type: error.name, message: error.message, stack: error.stack },
    }),
    autoLogging: {
      ignore: (req) => safePath(req.url) === '/health',
    },
  });
}
