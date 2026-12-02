import { staffActor } from '../../domain/actor.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import { writeAudit } from '../audit/service.js';
import type { Mailer } from '../mail/mailer.js';
import { passwordResetEmail } from '../mail/templates.js';
import { normaliseEmail } from './customer-service.js';
import { hashPassword, verifyPassword } from './password.js';
import { PASSWORD_RESET_TTL_SECONDS, RATE_RULES } from './policy.js';
import type { IssuedSession, SessionService } from './session-service.js';
import type { TwoFactorService } from './two-factor-service.js';

export const staffAuthErrors = {
  invalidCredentials: () =>
    new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect'),
  resetInvalid: () =>
    new AppError(
      400,
      'RESET_LINK_INVALID',
      'This reset link is invalid or has expired. Please ask for a new one.',
    ),
  wrongPassword: () => new AppError(400, 'WRONG_PASSWORD', 'Your current password is incorrect'),
};

export interface StaffAuthDeps {
  prisma: PrismaClient;
  sessions: SessionService;
  mailer: Mailer;
  limiter: RateLimiter;
  logger: Logger;
  webOrigin: string;
  twoFactor: TwoFactorService;
  now?: () => Date;
}

/** Admin and staff sign-in with email and password (decisions.md A-09). */
export class StaffAuthService {
  readonly #deps: StaffAuthDeps;
  readonly #now: () => Date;

  constructor(deps: StaffAuthDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  /**
   * After 5 wrong passwords for one account in 15 minutes, password sign-in for that account is
   * refused until the window ends (A-35). The same generic error covers a wrong email and a wrong
   * password.
   */
  async login(input: {
    email: string;
    password: string;
    ip: string;
    userAgent?: string | undefined;
    requestId?: string;
  }): Promise<
    | { kind: 'session'; issued: IssuedSession; userId: string; twoFactorSetupRequired: boolean }
    | { kind: 'challenge'; challenge: string }
  > {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.staffLoginPerIp, input.ip);
    await limiter.check(RATE_RULES.staffLoginFailuresPerEmail, email);

    const user = await prisma.user.findUnique({ where: { email } });
    const eligible =
      user !== null && user.isActive && (user.role === 'STAFF' || user.role === 'ADMIN');
    const passwordOk = await verifyPassword(eligible ? user.passwordHash : null, input.password);
    if (!eligible || !passwordOk) {
      await limiter.hit(RATE_RULES.staffLoginFailuresPerEmail, email).catch(() => undefined);
      throw staffAuthErrors.invalidCredentials();
    }

    await limiter.reset(RATE_RULES.staffLoginFailuresPerEmail, email);
    // With two-step sign-in on, the session only starts after the code (A-110).
    if (user.totpEnabledAt) {
      return { kind: 'challenge', challenge: await this.#deps.twoFactor.createChallenge(user.id) };
    }
    const issued = await prisma.$transaction(async (tx) => {
      const session = await this.#deps.sessions.create(
        { userId: user.id, kind: 'ADMIN', userAgent: input.userAgent },
        tx,
      );
      // Staff activity history (PRD): sign-ins are recorded; passwords and addresses are not.
      await writeAudit(tx, {
        actor: staffActor(user.id),
        action: 'staff.session.login',
        entity: 'User',
        entityId: user.id,
        requestId: input.requestId ?? null,
      });
      return session;
    });
    return {
      kind: 'session',
      issued,
      userId: user.id,
      twoFactorSetupRequired: this.#deps.twoFactor.adminRequired && user.role === 'ADMIN',
    };
  }

  /** Emails a single-use reset link. Same answer whether or not the account exists. */
  async requestPasswordReset(input: { email: string; ip: string }): Promise<void> {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.passwordResetPerIp, input.ip);
    await limiter.hit(RATE_RULES.passwordResetPerEmail, email);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive || (user.role !== 'STAFF' && user.role !== 'ADMIN')) return;

    const token = randomToken();
    const now = this.#now();
    await prisma.passwordReset.create({
      data: {
        userId: user.id,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(now.getTime() + PASSWORD_RESET_TTL_SECONDS * 1000),
        createdAt: now,
      },
    });
    const url = `${this.#deps.webOrigin}/admin/reset-password#${new URLSearchParams({ token }).toString()}`;
    void this.#deps.mailer
      .send(passwordResetEmail(email, url, PASSWORD_RESET_TTL_SECONDS / 60))
      .catch((error: unknown) => {
        this.#deps.logger.error({ err: error }, 'Password reset email could not be sent');
      });
  }

  /** Uses a reset link once, sets the new password and signs the account out everywhere. */
  async resetPassword(input: {
    token: string;
    password: string;
    ip: string;
    requestId?: string;
  }): Promise<void> {
    const { prisma, limiter } = this.#deps;
    await limiter.hit(RATE_RULES.verifyPerIp, input.ip);
    const now = this.#now();
    const tokenHash = sha256Hex(input.token);
    const passwordHash = await hashPassword(input.password);

    await prisma.$transaction(async (tx) => {
      const used = await tx.passwordReset.updateMany({
        where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (used.count === 0) throw staffAuthErrors.resetInvalid();
      const reset = await tx.passwordReset.findUniqueOrThrow({
        where: { tokenHash },
        include: { user: { select: { isActive: true, role: true } } },
      });
      if (!reset.user.isActive || reset.user.role === 'CUSTOMER')
        throw staffAuthErrors.resetInvalid();

      await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
      await tx.passwordReset.updateMany({
        where: { userId: reset.userId, usedAt: null },
        data: { usedAt: now },
      });
      await this.#deps.sessions.revokeAllForUser(reset.userId, 'PASSWORD_CHANGED', {}, tx);
      await writeAudit(tx, {
        actor: staffActor(reset.userId),
        action: 'staff.password.reset',
        entity: 'User',
        entityId: reset.userId,
        requestId: input.requestId ?? null,
      });
    });
  }

  /** Changes the password of the signed-in account and ends its other sessions. */
  async changePassword(input: {
    userId: string;
    familyId: string;
    currentPassword: string;
    newPassword: string;
    requestId?: string;
  }): Promise<void> {
    const { prisma } = this.#deps;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: input.userId } });
    if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
      throw staffAuthErrors.wrongPassword();
    }
    const passwordHash = await hashPassword(input.newPassword);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
      await this.#deps.sessions.revokeAllForUser(
        user.id,
        'PASSWORD_CHANGED',
        { exceptFamilyId: input.familyId },
        tx,
      );
      await writeAudit(tx, {
        actor: staffActor(user.id),
        action: 'staff.password.change',
        entity: 'User',
        entityId: user.id,
        requestId: input.requestId ?? null,
      });
    });
  }
}
