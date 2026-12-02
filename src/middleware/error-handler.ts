import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';

import { AppError, Errors, RateLimitError } from '../lib/errors.js';
import { reportError } from '../lib/error-tracking.js';
import type { Logger } from '../lib/logger.js';

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(Errors.notFound('Route not found'));
};

/** Body-parser errors carry a `type` and an HTTP status. */
interface HttpParserError {
  type: string;
  status: number;
}

function isParserError(error: unknown): error is HttpParserError {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { type?: unknown }).type === 'string' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

function toAppError(error: unknown): AppError | undefined {
  if (error instanceof AppError) return error;
  if (error instanceof ZodError) {
    // Paths and messages only: input values are never echoed back or logged.
    const issues = error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      code: issue.code,
      message: issue.message,
    }));
    return new AppError(400, 'VALIDATION_FAILED', 'The request is not valid', { issues });
  }
  if (isParserError(error)) {
    if (error.type === 'entity.parse.failed') {
      return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
    }
    if (error.type === 'entity.too.large') {
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
    }
    if (error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
      return new AppError(415, 'UNSUPPORTED_ENCODING', 'Unsupported request encoding');
    }
  }
  return undefined;
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const requestId = typeof req.id === 'string' ? req.id : 'unknown';
    const known = toAppError(error);

    if (!known || known.status >= 500) {
      // pino-http logs res.err on the "request errored" line, so that line shows the real cause
      // instead of only "failed with status code 500".
      res.err = error instanceof Error ? error : new Error(String(error));
    }
    if (!known) {
      logger.error({ err: error, requestId }, 'Unhandled error');
      reportError(error, { requestId });
    } else if (known.status >= 500) {
      logger.error({ err: known, requestId }, known.message);
      reportError(known, { requestId });
    }

    const appError = known ?? new AppError(500, 'INTERNAL', 'Something went wrong');
    const body: ErrorBody = {
      error: { code: appError.code, message: appError.message, requestId },
    };
    if (appError.details !== undefined) body.error.details = appError.details;
    if (appError instanceof RateLimitError) {
      res.setHeader('Retry-After', String(appError.retryAfterSeconds));
    }
    res.status(appError.status).json(body);
  };
}
