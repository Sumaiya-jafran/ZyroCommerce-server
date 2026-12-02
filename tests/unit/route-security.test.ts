import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../../src/app.js';
import { buildRegistry } from '../../src/http/build-registry.js';
import { defineRoute, RouteRegistry } from '../../src/http/route.js';
import { access } from '../../src/modules/auth/gate.js';
import { customerPasswordResetEmail } from '../../src/modules/mail/templates.js';
import { ResendMailer } from '../../src/modules/mail/mailer.js';
import { captureLogger } from '../helpers/log-capture.js';

describe('route security declarations', () => {
  const routes = buildRegistry().list();

  it('every route declares who may call it', () => {
    for (const route of routes) {
      expect(
        ['public', 'optionalCustomer', 'customer', 'staff'],
        `${route.method} ${route.path}`,
      ).toContain(route.access.kind);
    }
  });

  it('every state-changing route requires the CSRF token (webhooks use signatures instead)', () => {
    const unprotected = routes
      .filter((r) => r.method !== 'get' && !r.csrf)
      .filter((r) => !(r.path.startsWith('/webhooks/') && r.access.kind === 'public'))
      .map((r) => `${r.method} ${r.path}`);
    expect(unprotected).toEqual([]);
    const webhooks = routes.filter((r) => r.path.startsWith('/webhooks/'));
    expect(webhooks.map((r) => `${r.method} ${r.path}`)).toEqual([
      'post /webhooks/courier/:provider',
    ]);
  });

  it('every /admin route outside sign-in needs a staff session', () => {
    const signIn = new Set([
      'post /admin/auth/login',
      'post /admin/auth/login/two-factor',
      'post /admin/auth/refresh',
      'post /admin/auth/logout',
      'post /admin/auth/password/forgot',
      'post /admin/auth/password/reset',
    ]);
    const open = routes
      .filter((r) => r.path.startsWith('/admin') && !signIn.has(`${r.method} ${r.path}`))
      .filter((r) => r.access.kind !== 'staff')
      .map((r) => `${r.method} ${r.path}`);
    expect(open).toEqual([]);
  });

  it('opens only sign-in status and two-step set-up to an admin who has not set it up (A-110)', () => {
    const duringSetup = routes
      .filter((r) => r.access.kind === 'staff' && r.access.duringSetup === true)
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(duringSetup).toEqual([
      'get /admin/auth/me',
      'get /admin/auth/two-factor',
      'post /admin/auth/two-factor/enable',
      'post /admin/auth/two-factor/setup',
    ]);
  });

  it('refuses to define a signed-in route when no gate is configured', () => {
    expect(() => {
      defineRoute(
        Router(),
        new RouteRegistry(),
        '/x',
        {
          method: 'get',
          path: '/y',
          access: access.customer,
          summary: 's',
          tags: [],
          response: z.object({}),
        },
        () => ({}),
      );
    }).toThrow(/no AuthGate/);
  });
});

describe('CSRF on a public route', () => {
  function app() {
    return createApp({
      env: {
        CORS_ORIGINS: ['http://localhost:3000'],
        TRUST_PROXY_HOPS: 0,
        JSON_BODY_LIMIT: '10kb',
      },
      logger: captureLogger().logger,
      health: { version: '1', checkDatabase: () => Promise.resolve(true) },
      extraRoutes: (express, registry) => {
        const router = Router();
        defineRoute(
          router,
          registry,
          '/t',
          {
            method: 'post',
            path: '/do',
            access: access.public,
            summary: 's',
            tags: [],
            response: z.object({ ok: z.boolean() }),
          },
          () => ({ ok: true }),
        );
        express.use('/t', router);
      },
    }).app;
  }

  it('checks the token before validating input', async () => {
    const res = await request(app()).post('/t/do').send({ unexpected: true });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: 'CSRF_FAILED' } });
  });

  it('passes with a matching cookie and header', async () => {
    const res = await request(app())
      .post('/t/do')
      .set('Cookie', `zc_csrf=${'a'.repeat(43)}`)
      .set('x-csrf-token', 'a'.repeat(43))
      .set('origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
  });

  it('lets the browser send the CSRF header cross-origin (CORS preflight)', async () => {
    const res = await request(app())
      .options('/t/do')
      .set('origin', 'http://localhost:3000')
      .set('access-control-request-method', 'POST')
      .set('access-control-request-headers', 'content-type,x-csrf-token');
    expect(String(res.headers['access-control-allow-headers'])).toContain('x-csrf-token');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('email', () => {
  it('escapes the link in the HTML body', () => {
    const message = customerPasswordResetEmail(
      'a@example.test',
      'http://localhost:3000/reset-password#token=a"><script>',
      30,
    );
    expect(message.html).not.toContain('"><script>');
    expect(message.html).toContain('&quot;&gt;&lt;script&gt;');
    expect(message.text).toContain('expires in 30 minutes');
  });

  it('sends through the Resend API and reports only the status on failure', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fetchImpl = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{"to":"a@example.test"}', { status }));
    }) as unknown as typeof fetch;
    const mailer = new ResendMailer('re_test_key', 'Shop <no-reply@shop.test>', fetchImpl);
    await mailer.send({ to: 'a@example.test', subject: 'Hi', text: 't', html: '<p>h</p>' });
    expect(calls[0]?.url).toBe('https://api.resend.com/emails');
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe('Bearer re_test_key');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      from: 'Shop <no-reply@shop.test>',
      to: ['a@example.test'],
      subject: 'Hi',
      text: 't',
      html: '<p>h</p>',
    });

    status = 422;
    const error = await mailer
      .send({ to: 'a@example.test', subject: 'Hi', text: 't', html: 'h' })
      .catch((e: unknown) => e);
    expect(String(error)).toContain('status 422');
    expect(String(error)).not.toContain('a@example.test');
  });
});
