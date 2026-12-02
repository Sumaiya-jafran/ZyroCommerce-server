import type { Express, Request } from 'express';
import { Router } from 'express';
import { z } from 'zod';

import { defineRoute, type RouteRegistry } from '../../http/route.js';
import { pkceChallenge, randomToken } from '../../lib/crypto.js';
import { AppError, Errors } from '../../lib/errors.js';
import type { SessionKind } from '../../generated/prisma/enums.js';
import {
  clearSessionCookies,
  oauthCookieName,
  oauthCookieOptions,
  readCookie,
  sessionCookieNames,
  setSessionCookies,
} from './cookies.js';
import { issueCsrfToken } from './csrf.js';
import { access, authErrors } from './gate.js';
import { OAUTH_STATE_TTL_SECONDS, RATE_RULES } from './policy.js';
import { safeReturnTo } from './return-to.js';
import {
  AcceptedResponse,
  CustomerNameInput,
  CustomerPasswordInput,
  CustomerUserSchema,
  EmailInput,
  OkResponse,
  PasswordInput,
  PermissionSchema,
  ReturnToInput,
  SessionListSchema,
  StaffUserSchema,
  TokenInput,
} from './schemas.js';
import type { AuthServices } from './services.js';
import { clientIp, requestId } from '../../http/client-ip.js';
import type { IssuedSession } from './session-service.js';

function userAgent(req: Request): string | undefined {
  return req.get('user-agent');
}

export function mountAuthRoutes(app: Express, registry: RouteRegistry, auth: AuthServices): void {
  app.use('/auth', customerAuthRouter(registry, auth));
  app.use('/account', accountRouter(registry, auth));
  app.use('/admin/auth', staffAuthRouter(registry, auth));
}

/** Shared refresh and logout handling for both session kinds. */
function sessionHelpers(auth: AuthServices, kind: SessionKind) {
  const secure = auth.config.secureCookies;
  const names = sessionCookieNames(kind, secure);
  return {
    issue(res: Parameters<typeof setSessionCookies>[0], issued: IssuedSession) {
      setSessionCookies(res, kind, secure, issued, auth.now());
    },
    async refresh(req: Request, res: Parameters<typeof setSessionCookies>[0]) {
      await auth.limiter.hit(RATE_RULES.refreshPerIp, clientIp(req));
      const token = readCookie(req, names.refresh);
      if (token === undefined) throw authErrors.required();
      const result = await auth.sessions.refresh(kind, token, userAgent(req));
      if (!result.ok) {
        if (result.code === 'REFRESH_CONFLICT') {
          throw new AppError(
            409,
            'REFRESH_CONFLICT',
            'The session was refreshed elsewhere. Retry the request.',
          );
        }
        clearSessionCookies(res, kind, secure);
        throw authErrors.invalid();
      }
      setSessionCookies(res, kind, secure, result.issued, auth.now());
    },
    async logout(req: Request, res: Parameters<typeof setSessionCookies>[0]) {
      const token = readCookie(req, names.refresh);
      if (token !== undefined) {
        const result = await auth.sessions.familyOfRefreshToken(token, kind);
        if (result) await auth.sessions.revokeFamily(result, 'LOGOUT');
      }
      clearSessionCookies(res, kind, secure);
    },
  };
}

function customerAuthRouter(registry: RouteRegistry, auth: AuthServices): Router {
  const router = Router();
  const mount = '/auth';
  const session = sessionHelpers(auth, 'CUSTOMER');
  const secure = auth.config.secureCookies;
  const redirectUri = `${auth.config.apiPublicUrl}/auth/google/callback`;
  const loginError = (code: string) =>
    `${auth.config.webOrigin}/login?${new URLSearchParams({ error: code }).toString()}`;

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/csrf',
      access: access.public,
      summary:
        'Returns the CSRF token to send in the x-csrf-token header on every POST, PATCH, PUT and DELETE.',
      tags: ['auth'],
      response: z.object({ csrfToken: z.string() }),
    },
    (_input, { req, res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return { csrfToken: issueCsrfToken(req, res, secure) };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/session',
      access: access.optionalCustomer,
      summary:
        'The signed-in customer, or null. 401 ACCESS_TOKEN_EXPIRED means: refresh, then retry.',
      tags: ['auth'],
      response: z.object({ user: CustomerUserSchema.nullable() }),
    },
    (_input, { res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      return {
        user: caller
          ? { id: caller.user.id, name: caller.user.name, email: caller.user.email }
          : null,
      };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/register',
      access: access.public,
      summary:
        'Creates a customer account with name, email and password, and signs it in. No email is sent. 409 EMAIL_TAKEN when the address already has an account (A-111).',
      tags: ['auth'],
      body: z
        .object({ name: CustomerNameInput, email: EmailInput, password: CustomerPasswordInput })
        .strict(),
      response: z.object({ user: CustomerUserSchema }),
      successStatus: 201,
    },
    async ({ body }, { req, res }) => {
      const user = await auth.customers.register({ ...body, ip: clientIp(req) });
      session.issue(
        res,
        await auth.sessions.create({
          userId: user.id,
          kind: 'CUSTOMER',
          userAgent: userAgent(req),
        }),
      );
      return { user };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/login',
      access: access.public,
      summary:
        'Customer sign-in with email and password. 401 INVALID_CREDENTIALS for any wrong detail; 5 failures for one email in 15 minutes lock it for the window (A-111).',
      tags: ['auth'],
      body: z.object({ email: EmailInput, password: z.string().min(1).max(256) }).strict(),
      response: z.object({ user: CustomerUserSchema }),
    },
    async ({ body }, { req, res }) => {
      const user = await auth.customers.login({ ...body, ip: clientIp(req) });
      session.issue(
        res,
        await auth.sessions.create({
          userId: user.id,
          kind: 'CUSTOMER',
          userAgent: userAgent(req),
        }),
      );
      return { user };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password/forgot',
      access: access.public,
      summary:
        'Emails a customer password reset link valid for 30 minutes. Also how a Google-only account adds a password. Always answers 202.',
      tags: ['auth'],
      body: z.object({ email: EmailInput }).strict(),
      response: AcceptedResponse,
      successStatus: 202,
    },
    async ({ body }, { req }) => {
      await auth.customers.requestPasswordReset({ email: body.email, ip: clientIp(req) });
      return { status: 'accepted' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password/reset',
      access: access.public,
      summary:
        'Sets a new customer password with a reset link token, marks the email verified and signs the account out everywhere.',
      tags: ['auth'],
      body: z.object({ token: TokenInput, password: CustomerPasswordInput }).strict(),
      response: OkResponse,
    },
    async ({ body }, { req }) => {
      await auth.customers.resetPassword({
        token: body.token,
        password: body.password,
        ip: clientIp(req),
      });
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/google/start',
      access: access.public,
      summary:
        'Redirects to Google sign-in. Redirects back to /login?error=google_unavailable when it is switched off.',
      tags: ['auth'],
      query: z.object({ returnTo: ReturnToInput }).strict(),
      response: z.undefined(),
      successStatus: 303,
    },
    async ({ query }, { req, res }): Promise<undefined> => {
      await auth.limiter.hit(RATE_RULES.googlePerIp, clientIp(req));
      if (!auth.google) {
        res.redirect(303, loginError('google_unavailable'));
        return undefined;
      }
      const state = randomToken();
      const verifier = randomToken(48);
      const nonce = randomToken();
      const now = auth.now().getTime();
      res.cookie(
        oauthCookieName(secure),
        auth.oauthState.encode({
          state,
          verifier,
          nonce,
          returnTo: safeReturnTo(query.returnTo),
          exp: now + OAUTH_STATE_TTL_SECONDS * 1000,
        }),
        oauthCookieOptions(secure, OAUTH_STATE_TTL_SECONDS * 1000),
      );
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(
        303,
        auth.google.authorizationUrl({
          state,
          nonce,
          codeChallenge: pkceChallenge(verifier),
          redirectUri,
        }),
      );
      return undefined;
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/google/callback',
      access: access.public,
      summary: 'Google redirects here. Starts a customer session and redirects to the storefront.',
      tags: ['auth'],
      // Google adds parameters of its own (scope, authuser, prompt, hd), so unknown keys are allowed.
      query: z.looseObject({
        code: z.string().max(2048).optional(),
        state: z.string().max(256).optional(),
        error: z.string().max(256).optional(),
      }),
      response: z.undefined(),
      successStatus: 303,
    },
    async ({ query }, { req, res }): Promise<undefined> => {
      res.setHeader('Cache-Control', 'no-store');
      const cookieName = oauthCookieName(secure);
      const raw = readCookie(req, cookieName);
      res.clearCookie(cookieName, oauthCookieOptions(secure));
      const saved =
        raw === undefined ? undefined : auth.oauthState.decode(raw, auth.now().getTime());

      if (!auth.google || !saved || query.state !== saved.state) {
        res.redirect(303, loginError('google_failed'));
        return undefined;
      }
      if (query.error !== undefined || query.code === undefined) {
        res.redirect(303, loginError('google_cancelled'));
        return undefined;
      }
      let profile;
      try {
        profile = await auth.google.exchangeCode({
          code: query.code,
          codeVerifier: saved.verifier,
          redirectUri,
        });
      } catch {
        res.redirect(303, loginError('google_failed'));
        return undefined;
      }
      if (profile.nonce !== saved.nonce) {
        res.redirect(303, loginError('google_failed'));
        return undefined;
      }
      const result = await auth.customers.loginWithGoogle(profile);
      if (!result.ok) {
        res.redirect(303, loginError(result.reason));
        return undefined;
      }
      session.issue(
        res,
        await auth.sessions.create({
          userId: result.user.id,
          kind: 'CUSTOMER',
          userAgent: userAgent(req),
        }),
      );
      res.redirect(303, `${auth.config.webOrigin}${saved.returnTo}`);
      return undefined;
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/refresh',
      access: access.public,
      summary: 'Rotates the customer refresh token and issues a new access token.',
      tags: ['auth'],
      response: OkResponse,
    },
    async (_input, { req, res }) => {
      await session.refresh(req, res);
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/logout',
      access: access.public,
      summary: 'Ends the current customer session.',
      tags: ['auth'],
      response: OkResponse,
    },
    async (_input, { req, res }) => {
      await session.logout(req, res);
      return { status: 'ok' as const };
    },
  );

  return router;
}

function accountRouter(registry: RouteRegistry, auth: AuthServices): Router {
  const router = Router();
  const mount = '/account';
  const secure = auth.config.secureCookies;

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/sessions',
      access: access.customer,
      summary: 'Devices where this customer is signed in.',
      tags: ['account'],
      response: SessionListSchema,
    },
    async (_input, { auth: caller }) => {
      const sessions = await auth.sessions.listActive(caller.user.id, 'CUSTOMER');
      return {
        sessions: sessions.map((s) => ({
          id: s.familyId,
          signedInAt: s.signedInAt.toISOString(),
          lastUsedAt: s.lastUsedAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          userAgent: s.userAgent,
          current: s.familyId === caller.session.familyId,
        })),
      };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'delete',
      path: '/sessions/:id',
      access: access.customer,
      summary: 'Signs one device out.',
      tags: ['account'],
      params: z.object({ id: z.uuid() }),
      response: OkResponse,
    },
    async ({ params }, { res, auth: caller }) => {
      const owned = await auth.sessions.familyBelongsTo(params.id, caller.user.id, 'CUSTOMER');
      if (!owned) throw Errors.notFound('Session not found');
      await auth.sessions.revokeFamily(params.id, 'REVOKED_BY_USER');
      if (params.id === caller.session.familyId) clearSessionCookies(res, 'CUSTOMER', secure);
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/sessions/revoke-others',
      access: access.customer,
      summary: 'Signs every other device out.',
      tags: ['account'],
      response: z.object({ revoked: z.number().int() }),
    },
    async (_input, { auth: caller }) => {
      const revoked = await auth.sessions.revokeAllForUser(caller.user.id, 'REVOKED_BY_USER', {
        kind: 'CUSTOMER',
        exceptFamilyId: caller.session.familyId,
      });
      return { revoked };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/security',
      access: access.customer,
      summary: 'Whether this customer has a password and a linked Google account.',
      tags: ['account'],
      response: z.object({ hasPassword: z.boolean(), google: z.boolean() }),
    },
    async (_input, { res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      return auth.customers.security(caller.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password',
      access: access.customer,
      summary:
        'Sets or changes the password. currentPassword is required when the account already has one. Signs out the other devices.',
      tags: ['account'],
      body: z
        .object({
          currentPassword: z.string().min(1).max(256).optional(),
          newPassword: CustomerPasswordInput,
        })
        .strict(),
      response: OkResponse,
    },
    async ({ body }, { req, auth: caller }) => {
      await auth.limiter.hit(RATE_RULES.verifyPerIp, clientIp(req));
      await auth.customers.setPassword({
        userId: caller.user.id,
        familyId: caller.session.familyId,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      });
      return { status: 'ok' as const };
    },
  );

  return router;
}

function staffAuthRouter(registry: RouteRegistry, auth: AuthServices): Router {
  const router = Router();
  const mount = '/admin/auth';
  const session = sessionHelpers(auth, 'ADMIN');

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/login',
      access: access.public,
      summary:
        'Admin and staff sign-in with email and password. With two-step sign-in on, no session starts yet: the answer carries a challenge for POST /admin/auth/login/two-factor (A-110). twoFactorSetupRequired means the admin must set it up before using the rest of the admin.',
      tags: ['admin-auth'],
      body: z.object({ email: EmailInput, password: z.string().min(1).max(256) }).strict(),
      response: z.discriminatedUnion('status', [
        z.object({ status: z.literal('ok'), twoFactorSetupRequired: z.boolean() }),
        z.object({ status: z.literal('two_factor_required'), challenge: z.string() }),
      ]),
    },
    async ({ body }, { req, res }) => {
      const reqId = requestId(req);
      const result = await auth.staff.login({
        email: body.email,
        password: body.password,
        ip: clientIp(req),
        userAgent: userAgent(req),
        ...(reqId ? { requestId: reqId } : {}),
      });
      if (result.kind === 'challenge') {
        res.setHeader('Cache-Control', 'no-store');
        return { status: 'two_factor_required' as const, challenge: result.challenge };
      }
      session.issue(res, result.issued);
      return { status: 'ok' as const, twoFactorSetupRequired: result.twoFactorSetupRequired };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/login/two-factor',
      access: access.public,
      summary:
        'Second sign-in step: a 6-digit code from the authenticator app or a backup code. Five wrong codes end the challenge (A-110).',
      tags: ['admin-auth'],
      body: z.object({ challenge: TokenInput, code: TwoFactorCodeInput }).strict(),
      response: OkResponse,
    },
    async ({ body }, { req, res }) => {
      await auth.limiter.hit(RATE_RULES.verifyPerIp, clientIp(req));
      const { issued } = await auth.twoFactor.completeChallenge({
        challenge: body.challenge,
        code: body.code,
        userAgent: userAgent(req),
        requestId: requestId(req),
      });
      session.issue(res, issued);
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/me',
      access: access.staffDuringSetup,
      summary:
        'The signed-in admin or staff member, their effective permissions and two-step sign-in state.',
      tags: ['admin-auth'],
      response: z.object({
        user: StaffUserSchema,
        permissions: z.array(PermissionSchema),
        twoFactor: z.object({ enabled: z.boolean(), setupRequired: z.boolean() }),
      }),
    },
    (_input, { res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      return {
        user: {
          id: caller.user.id,
          name: caller.user.name,
          email: caller.user.email,
          role: caller.user.role as 'STAFF' | 'ADMIN',
        },
        permissions: [...caller.permissions].sort(),
        twoFactor: {
          enabled: caller.twoFactorEnabled,
          setupRequired: caller.twoFactorSetupRequired,
        },
      };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/refresh',
      access: access.public,
      summary: 'Rotates the admin refresh token and issues a new access token.',
      tags: ['admin-auth'],
      response: OkResponse,
    },
    async (_input, { req, res }) => {
      await session.refresh(req, res);
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/logout',
      access: access.public,
      summary: 'Ends the current admin session.',
      tags: ['admin-auth'],
      response: OkResponse,
    },
    async (_input, { req, res }) => {
      await session.logout(req, res);
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password/forgot',
      access: access.public,
      summary: 'Emails a password reset link valid for 30 minutes. Always answers 202.',
      tags: ['admin-auth'],
      body: z.object({ email: EmailInput }).strict(),
      response: AcceptedResponse,
      successStatus: 202,
    },
    async ({ body }, { req }) => {
      await auth.staff.requestPasswordReset({ email: body.email, ip: clientIp(req) });
      return { status: 'accepted' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password/reset',
      access: access.public,
      summary: 'Sets a new password with a reset link token and signs the account out everywhere.',
      tags: ['admin-auth'],
      body: z.object({ token: TokenInput, password: PasswordInput }).strict(),
      response: OkResponse,
    },
    async ({ body }, { req }) => {
      const reqId = requestId(req);
      await auth.staff.resetPassword({
        token: body.token,
        password: body.password,
        ip: clientIp(req),
        ...(reqId ? { requestId: reqId } : {}),
      });
      return { status: 'ok' as const };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/password/change',
      access: access.staff(),
      summary: 'Changes the signed-in account password and signs out its other sessions.',
      tags: ['admin-auth'],
      body: z
        .object({ currentPassword: z.string().min(1).max(256), newPassword: PasswordInput })
        .strict(),
      response: OkResponse,
    },
    async ({ body }, { req, auth: caller }) => {
      const reqId = requestId(req);
      await auth.staff.changePassword({
        userId: caller.user.id,
        familyId: caller.session.familyId,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        ...(reqId ? { requestId: reqId } : {}),
      });
      return { status: 'ok' as const };
    },
  );

  twoFactorRoutes(router, registry, mount, auth);

  return router;
}

const TwoFactorCodeInput = z.string().trim().min(6).max(20);
const RecoveryCodesResponse = z.object({ recoveryCodes: z.array(z.string()) });

/** Setting up and managing two-step sign-in for the signed-in account (A-110, FR-R2-26 to 28). */
function twoFactorRoutes(
  router: Router,
  registry: RouteRegistry,
  mount: string,
  auth: AuthServices,
): void {
  const tags = ['admin-auth'];

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'get',
      path: '/two-factor',
      access: access.staffDuringSetup,
      summary: 'Whether two-step sign-in is on, required, and how many backup codes are left.',
      tags,
      response: z.object({
        enabled: z.boolean(),
        enabledAt: z.iso.datetime().nullable(),
        required: z.boolean(),
        recoveryCodesLeft: z.number().int(),
      }),
    },
    async (_input, { res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      return auth.twoFactor.status(caller.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/two-factor/setup',
      access: access.staffDuringSetup,
      summary:
        'Starts set-up: a new secret and the otpauth link for the QR code. Confirm within 15 minutes with POST /two-factor/enable.',
      tags,
      response: z.object({ secret: z.string(), otpauthUrl: z.string() }),
    },
    async (_input, { res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      return auth.twoFactor.startSetup(caller.user.id);
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/two-factor/enable',
      access: access.staffDuringSetup,
      summary:
        'Turns two-step sign-in on with the first code from the app. Returns ten backup codes, shown only this once, and signs out the account’s other sessions. Audited.',
      tags,
      body: z.object({ code: TwoFactorCodeInput }).strict(),
      response: RecoveryCodesResponse,
    },
    async ({ body }, { req, res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      const recoveryCodes = await auth.twoFactor.confirmSetup({
        userId: caller.user.id,
        familyId: caller.session.familyId,
        code: body.code,
        requestId: requestId(req),
      });
      return { recoveryCodes };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/two-factor/recovery-codes',
      access: access.staff(),
      summary: 'New backup codes with a code from the app; the old ones stop working. Audited.',
      tags,
      body: z.object({ code: TwoFactorCodeInput }).strict(),
      response: RecoveryCodesResponse,
    },
    async ({ body }, { req, res, auth: caller }) => {
      res.setHeader('Cache-Control', 'no-store');
      const recoveryCodes = await auth.twoFactor.regenerateRecoveryCodes({
        userId: caller.user.id,
        code: body.code,
        requestId: requestId(req),
      });
      return { recoveryCodes };
    },
  );

  defineRoute(
    router,
    registry,
    mount,
    {
      method: 'post',
      path: '/two-factor/disable',
      access: access.staff(),
      summary:
        'Switches two-step sign-in off with an app or backup code. Not allowed for the admin while it is required (403 TWO_FACTOR_REQUIRED). Audited.',
      tags,
      body: z.object({ code: TwoFactorCodeInput }).strict(),
      response: OkResponse,
    },
    async ({ body }, { req, auth: caller }) => {
      await auth.twoFactor.disable({
        userId: caller.user.id,
        familyId: caller.session.familyId,
        code: body.code,
        requestId: requestId(req),
      });
      return { status: 'ok' as const };
    },
  );
}
