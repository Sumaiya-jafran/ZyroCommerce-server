import type { Request } from 'express';

import type { Actor } from '../../domain/actor.js';
import { staffActor } from '../../domain/actor.js';
import { effectivePermissions, type Permission } from '../../domain/permissions.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import type { SessionKind, UserRole } from '../../generated/prisma/enums.js';
import type { AccessTokenCodec } from './access-token.js';
import { readCookie, sessionCookieNames } from './cookies.js';
import { roleFits } from './session-service.js';

/**
 * Who may call a route. Every route must declare one (build rule 6); the gate enforces it on the
 * server before the handler runs.
 */
export type Access =
  | { readonly kind: 'public' }
  /** Public, but resolves the customer when signed in. */
  | { readonly kind: 'optionalCustomer' }
  | { readonly kind: 'customer' }
  /**
   * Admin or staff holding every listed permission. An empty list means any active staff.
   * `duringSetup` routes stay open to an admin who still has to set up two-step sign-in (A-110).
   */
  | {
      readonly kind: 'staff';
      readonly permissions: readonly Permission[];
      readonly duringSetup?: boolean;
    };

export const access = {
  public: { kind: 'public' },
  optionalCustomer: { kind: 'optionalCustomer' },
  customer: { kind: 'customer' },
  staff: (...permissions: Permission[]) => ({ kind: 'staff', permissions }) as const,
  /** Any staff, also before a required two-step set-up is done: sign-in status and set-up. */
  staffDuringSetup: { kind: 'staff', permissions: [], duringSetup: true },
} as const;

export interface AuthUser {
  id: string;
  name: string;
  email: string | null;
  role: UserRole;
}

export interface AuthSession {
  id: string;
  familyId: string;
}

export interface CustomerAuth {
  kind: 'customer';
  user: AuthUser;
  session: AuthSession;
}

export interface StaffAuth {
  kind: 'staff';
  user: AuthUser;
  session: AuthSession;
  permissions: ReadonlySet<Permission>;
  actor: Actor;
  twoFactorEnabled: boolean;
  /** An admin who must set up two-step sign-in before using the rest of the admin. */
  twoFactorSetupRequired: boolean;
}

export type AuthFor<A extends Access> = A extends { kind: 'customer' }
  ? CustomerAuth
  : A extends { kind: 'staff' }
    ? StaffAuth
    : A extends { kind: 'optionalCustomer' }
      ? CustomerAuth | null
      : null;

export const authErrors = {
  required: () => new AppError(401, 'UNAUTHORIZED', 'Please sign in to continue'),
  /** The client should call the refresh route and retry once. */
  expired: () => new AppError(401, 'ACCESS_TOKEN_EXPIRED', 'Your session needs refreshing'),
  invalid: () =>
    new AppError(401, 'SESSION_INVALID', 'Your session has ended. Please sign in again.'),
  forbidden: () => new AppError(403, 'FORBIDDEN', 'You do not have permission to do this'),
  twoFactorSetupRequired: () =>
    new AppError(
      403,
      'TWO_FACTOR_SETUP_REQUIRED',
      'Set up two-step sign-in before using the admin',
    ),
};

export interface AuthGateDeps {
  prisma: PrismaClient;
  codec: AccessTokenCodec;
  secureCookies: boolean;
  adminTwoFactorRequired: boolean;
  now?: () => Date;
}

export class AuthGate {
  readonly #deps: AuthGateDeps;
  readonly #now: () => Date;

  constructor(deps: AuthGateDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  get secureCookies(): boolean {
    return this.#deps.secureCookies;
  }

  async resolve(req: Request, rule: Access): Promise<CustomerAuth | StaffAuth | null> {
    switch (rule.kind) {
      case 'public':
        return null;
      case 'optionalCustomer':
        return this.#customer(req, false);
      case 'customer':
        return this.#customer(req, true);
      case 'staff':
        return this.#staff(req, rule.permissions, rule.duringSetup === true);
    }
  }

  async #customer(req: Request, required: boolean): Promise<CustomerAuth | null> {
    const found = await this.#session(req, 'CUSTOMER', required);
    if (!found) return null;
    return { kind: 'customer', user: found.user, session: found.session };
  }

  async #staff(
    req: Request,
    required: readonly Permission[],
    duringSetup: boolean,
  ): Promise<StaffAuth> {
    const found = await this.#session(req, 'ADMIN', true);
    if (!found) throw authErrors.required();
    const twoFactorSetupRequired =
      this.#deps.adminTwoFactorRequired && found.user.role === 'ADMIN' && !found.twoFactorEnabled;
    if (twoFactorSetupRequired && !duringSetup) throw authErrors.twoFactorSetupRequired();
    const grants = await this.#deps.prisma.staffPermission.findMany({
      where: { userId: found.user.id },
      select: { permission: true },
    });
    const permissions = effectivePermissions({
      role: found.user.role,
      isActive: true,
      grants: grants.map((g) => g.permission),
    });
    if (!required.every((permission) => permissions.has(permission))) throw authErrors.forbidden();
    return {
      kind: 'staff',
      user: found.user,
      session: found.session,
      permissions,
      actor: staffActor(found.user.id),
      twoFactorEnabled: found.twoFactorEnabled,
      twoFactorSetupRequired,
    };
  }

  async #session(
    req: Request,
    kind: SessionKind,
    required: boolean,
  ): Promise<{ user: AuthUser; session: AuthSession; twoFactorEnabled: boolean } | null> {
    const token = readCookie(req, sessionCookieNames(kind, this.#deps.secureCookies).access);
    if (token === undefined) {
      if (required) throw authErrors.required();
      return null;
    }
    const now = this.#now();
    const verified = this.#deps.codec.verify(token, Math.floor(now.getTime() / 1000));
    if (!verified.ok)
      throw verified.reason === 'expired' ? authErrors.expired() : authErrors.invalid();
    const { claims } = verified;
    if (claims.kind !== kind) throw authErrors.invalid();

    // The row is checked on every request, so a revoked or expired session stops working at once.
    const session = await this.#deps.prisma.session.findUnique({
      where: { id: claims.sessionId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            isActive: true,
            totpEnabledAt: true,
          },
        },
      },
    });
    if (session?.userId !== claims.userId || session.kind !== kind) {
      throw authErrors.invalid();
    }
    if (session.revokedAt !== null) {
      // A row rotated by a refresh in another tab: the browser already holds the next token.
      if (session.revokedReason === 'ROTATED') throw authErrors.expired();
      throw authErrors.invalid();
    }
    if (session.expiresAt <= now || session.idleExpiresAt <= now) throw authErrors.invalid();
    if (!session.user.isActive || !roleFits(kind, session.user.role)) throw authErrors.invalid();

    const { isActive: _isActive, totpEnabledAt, ...user } = session.user;
    return {
      user,
      session: { id: session.id, familyId: session.familyId },
      twoFactorEnabled: totpEnabledAt !== null,
    };
  }
}
