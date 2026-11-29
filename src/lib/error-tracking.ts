/**
 * Error tracking with Sentry (Q-34, A-92). Off unless SENTRY_DSN is set. Customer data never
 * leaves the server: the SDK's data collection is switched off, request bodies, cookies, headers and query strings
 * are dropped, and every remaining text goes through the same scrubber as the logs.
 */
import * as Sentry from '@sentry/node';

import { redact, scrubText } from './redact.js';

type SentryEvent = Sentry.ErrorEvent;

let enabled = false;

/** Removes anything that could identify a customer or carry a secret. Exported for tests. */
export function scrubEvent(event: SentryEvent): SentryEvent {
  delete event.user;
  delete event.breadcrumbs;
  if (event.request) {
    const { method, url } = event.request;
    event.request = {
      ...(method ? { method } : {}),
      // Paths can hold order links; keep only the route shape.
      ...(url
        ? { url: scrubText(url.split('?')[0] ?? '').replace(/[A-Za-z0-9_-]{20,}/g, ':token') }
        : {}),
    };
  }
  if (event.message) event.message = scrubText(event.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubText(exception.value);
    for (const frame of exception.stacktrace?.frames ?? []) delete frame.vars;
  }
  if (event.extra) event.extra = redact(event.extra) as SentryEvent['extra'];
  if (event.contexts) event.contexts = redact(event.contexts) as SentryEvent['contexts'];
  if (event.tags) event.tags = redact(event.tags) as SentryEvent['tags'];
  return event;
}

export function initErrorTracking(options: {
  dsn: string | undefined;
  environment: string;
  release: string;
}): void {
  if (!options.dsn || enabled) return;
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    // Collect nothing about the request or the customer (@sentry/core DataCollection options).
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    // Errors only: no performance tracing, which also keeps within the free plan.
    tracesSampleRate: 0,
    beforeSend: scrubEvent,
  });
  enabled = true;
}

/** Sends an unexpected error. A no-op while error tracking is off. */
export function reportError(
  error: unknown,
  context: { requestId?: string; job?: string } = {},
): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (context.requestId) scope.setTag('requestId', context.requestId);
    if (context.job) scope.setTag('job', context.job);
    Sentry.captureException(error);
  });
}

/** Sends what is still queued before the process exits. */
export async function flushErrorTracking(timeoutMs = 2000): Promise<void> {
  if (enabled) await Sentry.flush(timeoutMs);
}
