import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../../src/app.js';
import { defineRoute } from '../../src/http/route.js';
import { access } from '../../src/modules/auth/gate.js';
import type { ErrorBody } from '../../src/middleware/error-handler.js';
import { Errors } from '../../src/lib/errors.js';
import { captureLogger } from '../helpers/log-capture.js';

function errorOf(res: { body: unknown }): ErrorBody['error'] {
  return (res.body as ErrorBody).error;
}

const env = {
  CORS_ORIGINS: ['http://localhost:3000'],
  TRUST_PROXY_HOPS: 0,
  JSON_BODY_LIMIT: '1kb',
};

function build(databaseUp = true) {
  const capture = captureLogger();
  const built = createApp({
    env,
    logger: capture.logger,
    health: { version: '9.9.9', checkDatabase: () => Promise.resolve(databaseUp) },
  });
  return { ...built, lines: capture.lines };
}

describe('system routes', () => {
  it('GET /health returns ok with a request id header', async () => {
    const { app } = build();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'zyrocommerce-api', version: '9.9.9' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a well-formed incoming request id and replaces a malformed one', async () => {
    const { app } = build();
    const good = await request(app).get('/health').set('x-request-id', 'abcdef12-3456');
    expect(good.headers['x-request-id']).toBe('abcdef12-3456');
    const bad = await request(app).get('/health').set('x-request-id', '<script>');
    expect(bad.headers['x-request-id']).not.toBe('<script>');
  });

  it('GET /ready reports the database', async () => {
    const up = await request(build(true).app).get('/ready');
    expect(up.status).toBe(200);
    expect(up.body).toEqual({ status: 'ready', checks: { database: 'up' } });

    const down = await request(build(false).app).get('/ready');
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ status: 'not_ready', checks: { database: 'down' } });
  });

  it('rejects unexpected query parameters on routes that declare none', async () => {
    const res = await request(build().app).get('/health?debug=1');
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('sets security headers and hides the framework', async () => {
    const res = await request(build().app).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('allows only configured CORS origins', async () => {
    const { app } = build();
    const allowed = await request(app).get('/health').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const denied = await request(app).get('/health').set('Origin', 'https://evil.test');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('error handling', () => {
  function withTestRoutes() {
    const capture = captureLogger();
    const built = createApp({
      env,
      logger: capture.logger,
      health: { version: '1', checkDatabase: () => Promise.resolve(true) },
      extraRoutes: (app, registry) => {
        const router = Router();
        defineRoute(
          router,
          registry,
          '/test',
          {
            method: 'post',
            access: access.public,
            csrf: false,
            path: '/echo',
            summary: 'test',
            tags: ['test'],
            body: z.object({ qty: z.number().int().positive(), phone: z.string() }),
            response: z.object({ qty: z.number() }),
          },
          ({ body }) => ({ qty: body.qty, phone: body.phone }),
        );
        defineRoute(
          router,
          registry,
          '/test',
          {
            method: 'get',
            access: access.public,
            path: '/boom',
            summary: 'test',
            tags: ['test'],
            response: z.object({}),
          },
          () => {
            throw new Error('database password is hunter2 for 01712345678');
          },
        );
        defineRoute(
          router,
          registry,
          '/test',
          {
            method: 'get',
            access: access.public,
            path: '/missing',
            summary: 'test',
            tags: ['test'],
            response: z.object({}),
          },
          () => {
            throw Errors.notFound('Order not found');
          },
        );
        app.use('/test', router);
      },
    });
    return { app: built.app, lines: capture.lines };
  }

  it('returns 404 JSON for unknown routes', async () => {
    const res = await request(build().app).get('/nope');
    expect(res.status).toBe(404);
    expect(errorOf(res)).toMatchObject({ code: 'NOT_FOUND' });
    expect(typeof errorOf(res).requestId).toBe('string');
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await request(withTestRoutes().app)
      .post('/test/echo')
      .set('Content-Type', 'application/json')
      .send('{"qty":');
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('INVALID_JSON');
  });

  it('returns 413 for oversized bodies', async () => {
    const res = await request(withTestRoutes().app)
      .post('/test/echo')
      .send({ qty: 1, phone: 'x'.repeat(2000) });
    expect(res.status).toBe(413);
  });

  it('returns 400 with issue paths but without input values', async () => {
    const res = await request(withTestRoutes().app)
      .post('/test/echo')
      .send({ qty: -1, phone: '01712345678' });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    expect((errorOf(res).details as { issues: { path: string }[] }).issues[0]?.path).toBe('qty');
    expect(JSON.stringify(res.body)).not.toContain('01712345678');
  });

  it('strips response fields the schema does not list', async () => {
    const res = await request(withTestRoutes().app)
      .post('/test/echo')
      .send({ qty: 2, phone: '01712345678' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ qty: 2 });
  });

  it('maps AppError to its status', async () => {
    const res = await request(withTestRoutes().app).get('/test/missing');
    expect(res.status).toBe(404);
    expect(errorOf(res)).toMatchObject({ code: 'NOT_FOUND', message: 'Order not found' });
  });

  it('hides unexpected errors from the caller and keeps PII out of the logs', async () => {
    const { app, lines } = withTestRoutes();
    const res = await request(app).get('/test/boom');
    expect(res.status).toBe(500);
    expect(errorOf(res)).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong' });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
    const logged = lines().join('\n');
    expect(logged).toContain('Unhandled error');
    expect(logged).not.toContain('01712345678');
  });

  it('logs requests without query strings', async () => {
    const { app, lines } = withTestRoutes();
    await request(app).get('/test/missing?phone=01712345678&token=abc');
    const logged = lines().join('\n');
    expect(logged).toContain('/test/missing');
    expect(logged).not.toContain('token=abc');
    expect(logged).not.toContain('01712345678');
  });
});
