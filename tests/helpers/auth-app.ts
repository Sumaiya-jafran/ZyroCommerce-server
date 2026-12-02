import type { CourierAdapter } from '../../src/modules/courier/adapter.js';
import type { CourierProvider } from '../../src/generated/prisma/enums.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import request from 'supertest';

import { createApp } from '../../src/app.js';
import type { RouteRegistry } from '../../src/http/route.js';
import { MemoryRateLimitStore, RateLimiter } from '../../src/lib/rate-limit.js';
import type { GoogleOAuth, GoogleProfile } from '../../src/modules/auth/google.js';
import { hashPassword } from '../../src/modules/auth/password.js';
import { createAuthServices } from '../../src/modules/auth/services.js';
import { MockCourier } from '../../src/modules/courier/mock.js';
import { JobWorker } from '../../src/modules/jobs/worker.js';
import { MemoryMailer } from '../../src/modules/mail/mailer.js';
import { OrderLinkCodec } from '../../src/modules/orders/identifiers.js';
import { LocalDiskStorage } from '../../src/modules/media/storage.js';
import type { Permission, StaffPreset } from '../../src/generated/prisma/enums.js';
import { PRESET_PERMISSIONS } from '../../src/domain/permissions.js';
import { prisma } from './db.js';
import { captureLogger } from './log-capture.js';

export const WEB_ORIGIN = 'http://localhost:3000';
export const MOCK_COURIER_SECRET = 'mock-courier-test-secret-0123456789abcdef';
export const TEST_SECRET = 'test-secret-that-is-at-least-32-characters-long';
export const API_URL = 'http://localhost:4000';

/** A clock the test moves by hand. */
export class TestClock {
  #now: number;

  constructor(start = Date.UTC(2026, 10, 29, 9, 0, 0)) {
    this.#now = start;
  }

  now = (): Date => new Date(this.#now);

  advanceSeconds(seconds: number): void {
    this.#now += seconds * 1000;
  }
}

/** Stands in for Google: remembers the nonce it was given and returns a chosen profile. */
export class FakeGoogle implements GoogleOAuth {
  profile: Omit<GoogleProfile, 'nonce'> = {
    sub: 'google-sub-1',
    email: 'shopper@example.test',
    emailVerified: true,
    name: 'Rahim Uddin',
  };
  fail = false;
  lastNonce: string | null = null;
  lastChallenge: string | null = null;
  codes: string[] = [];

  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
    redirectUri: string;
  }): string {
    this.lastNonce = input.nonce;
    this.lastChallenge = input.codeChallenge;
    return `https://accounts.google.test/auth?state=${encodeURIComponent(input.state)}`;
  }

  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GoogleProfile> {
    this.codes.push(input.code);
    if (this.fail) return Promise.reject(new Error('exchange failed'));
    return Promise.resolve({ ...this.profile, nonce: this.lastNonce });
  }
}

/** Uploaded test images land here (cleared by the tests that use it). */
export const TEST_UPLOAD_DIR = join(tmpdir(), 'zyrocommerce-test-uploads');

export interface AuthTestApp {
  app: Express;
  registry: RouteRegistry;
  mailer: MemoryMailer;
  clock: TestClock;
  google: FakeGoogle;
  lines: () => string[];
  /** The test courier; set `down` to act out an outage. Webhook secret: MOCK_COURIER_SECRET. */
  courier: MockCourier;
  /** A job worker sharing this app's mailer and secrets. */
  worker: JobWorker;
}

export function buildAuthApp(
  options: {
    google?: boolean;
    extraRoutes?: (app: Express, registry: RouteRegistry) => void;
    /** Also register this (fake-network) Steadfast adapter. */
    steadfast?: CourierAdapter;
    /**
     * Admins must set up two-step sign-in (A-110). Off by default so other tests can sign an
     * admin in with a password alone; the two-step tests switch it on.
     */
    adminTwoFactor?: boolean;
  } = {},
): AuthTestApp {
  const capture = captureLogger();
  const mailer = new MemoryMailer();
  const clock = new TestClock();
  const google = new FakeGoogle();
  const auth = createAuthServices({
    prisma,
    mailer,
    limiter: new RateLimiter(new MemoryRateLimitStore(() => clock.now().getTime()), capture.logger),
    logger: capture.logger,
    google: options.google === false ? null : google,
    config: {
      secret: TEST_SECRET,
      webOrigin: WEB_ORIGIN,
      apiPublicUrl: API_URL,
      secureCookies: false,
      adminTwoFactorRequired: options.adminTwoFactor ?? false,
    },
    now: clock.now,
  });
  const courier = new MockCourier(MOCK_COURIER_SECRET);
  const couriers = new Map<CourierProvider, CourierAdapter>([[courier.provider, courier]]);
  if (options.steadfast) couriers.set(options.steadfast.provider, options.steadfast);
  const { app, registry } = createApp({
    couriers,
    env: { CORS_ORIGINS: [WEB_ORIGIN], TRUST_PROXY_HOPS: 0, JSON_BODY_LIMIT: '100kb' },
    logger: capture.logger,
    health: { version: 'test', checkDatabase: () => Promise.resolve(true) },
    auth,
    prisma,
    media: new LocalDiskStorage(TEST_UPLOAD_DIR, `${API_URL}/media`),
    ...(options.extraRoutes ? { extraRoutes: options.extraRoutes } : {}),
  });
  const worker = new JobWorker({
    prisma,
    mailer,
    logger: capture.logger,
    links: new OrderLinkCodec(TEST_SECRET),
    webOrigin: WEB_ORIGIN,
    couriers,
    // Real time: jobs get their run time from the database clock, not the test clock.
  });
  return { app, registry, mailer, clock, google, lines: capture.lines, worker, courier };
}

/** A cookie-keeping client that sends the CSRF header like the storefront does. */
export async function browser(app: Express) {
  const agent = request.agent(app);
  const res = await agent.get('/auth/csrf');
  const csrfToken = (res.body as { csrfToken: string }).csrfToken;
  return {
    agent,
    csrfToken,
    post: (path: string, body?: object) => {
      const req = agent.post(path).set('x-csrf-token', csrfToken).set('origin', WEB_ORIGIN);
      return body === undefined ? req : req.send(body);
    },
    put: (path: string, body: object) =>
      agent.put(path).set('x-csrf-token', csrfToken).set('origin', WEB_ORIGIN).send(body),
    patch: (path: string, body: object) =>
      agent.patch(path).set('x-csrf-token', csrfToken).set('origin', WEB_ORIGIN).send(body),
    del: (path: string) =>
      agent.delete(path).set('x-csrf-token', csrfToken).set('origin', WEB_ORIGIN),
    get: (path: string) => agent.get(path),
  };
}

export type Browser = Awaited<ReturnType<typeof browser>>;

/** Pulls the token out of the link in the last email ("...#token=...&returnTo=..."). */
export function tokenFromLastEmail(mailer: MemoryMailer): string {
  const text = mailer.last()?.text ?? '';
  const match = /#token=([A-Za-z0-9_-]{43})/.exec(text);
  if (!match?.[1]) throw new Error('No token in the last email');
  return match[1];
}

export const STAFF_PASSWORD = 'correct horse battery staple';

let staffCounter = 0;

export async function createStaff(
  options: {
    role?: 'ADMIN' | 'STAFF';
    preset?: StaffPreset;
    permissions?: Permission[];
    isActive?: boolean;
  } = {},
) {
  staffCounter += 1;
  const role = options.role ?? 'STAFF';
  const user = await prisma.user.create({
    data: {
      name: `Staff ${String(staffCounter)}`,
      email: `staff-${String(staffCounter)}@example.test`,
      role,
      passwordHash: await hashPassword(STAFF_PASSWORD),
      staffPreset: options.preset ?? null,
      isActive: options.isActive ?? true,
    },
  });
  const permissions =
    options.permissions ?? (options.preset ? [...PRESET_PERMISSIONS[options.preset]] : []);
  if (role === 'STAFF' && permissions.length > 0) {
    await prisma.staffPermission.createMany({
      data: permissions.map((permission) => ({
        userId: user.id,
        permission,
        grantedById: user.id,
      })),
    });
  }
  return user;
}

export async function signInStaff(app: Express, email: string, password = STAFF_PASSWORD) {
  const b = await browser(app);
  const res = await b.post('/admin/auth/login', { email, password });
  if (res.status !== 200) throw new Error(`Staff login failed: ${String(res.status)}`);
  return b;
}

export const CUSTOMER_PASSWORD = 'shopper password 1';

/** Signs a customer in with email and password, creating the account on first use. */
export async function signInCustomer(t: AuthTestApp, email = 'shopper@example.test') {
  const b = await browser(t.app);
  await customerPasswordLogin(b, email);
  return b;
}

/** Registers the address if it is new, else logs in. Returns the response that set the session. */
export async function customerPasswordLogin(b: Browser, email: string) {
  const registered = await b.post('/auth/register', {
    name: 'Test Shopper',
    email,
    password: CUSTOMER_PASSWORD,
  });
  if (registered.status === 201) return registered;
  if (registered.status !== 409) throw new Error(`Register failed: ${String(registered.status)}`);
  return b.post('/auth/login', { email, password: CUSTOMER_PASSWORD }).expect(200);
}
