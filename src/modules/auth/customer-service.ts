import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Mailer } from '../mail/mailer.js';
import { customerPasswordResetEmail } from '../mail/templates.js';
import type { GoogleProfile } from './google.js';
import { hashPassword, verifyPassword } from './password.js';
import { PASSWORD_RESET_TTL_SECONDS, RATE_RULES } from './policy.js';
import type { SessionService } from './session-service.js';

export interface CustomerUser {
  id: string;
  name: string;
  email: string | null;
}

export const customerAuthErrors = {
  invalidCredentials: () =>
    new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect'),
  emailTaken: () =>
    new AppError(
      409,
      'EMAIL_TAKEN',
      'An account with this email already exists. Log in, or use “Forgot password”.',
    ),
  resetInvalid: () =>
    new AppError(
      400,
      'RESET_LINK_INVALID',
      'This reset link is invalid or has expired. Please ask for a new one.',
    ),
  wrongPassword: () => new AppError(400, 'WRONG_PASSWORD', 'Your current password is incorrect'),
};

/** Why a Google sign-in was refused. Sent to the storefront as ?error=<code>. */
export type GoogleLoginFailure = 'google_email_unverified' | 'account_unavailable';

export interface CustomerAuthDeps {
  prisma: PrismaClient;
  sessions: SessionService;
  mailer: Mailer;
  limiter: RateLimiter;
  logger: Logger;
  webOrigin: string;
  now?: () => Date;
}

/**
 * Customer sign-in with email and password, or with Google (decisions.md A-111, which replaces
 * the email sign-in link of A-08). Signing up and signing in never send an email; only a
 * forgotten password does.
 */
export class CustomerAuthService {
  readonly #deps: CustomerAuthDeps;
  readonly #now: () => Date;

  constructor(deps: CustomerAuthDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  /**
   * Creates a customer with a password. The email is not verified yet: nothing is sent. If the
   * address already has an account (Google, an older email-link account, or staff), sign-up is
   * refused and the person is pointed to log in or reset the password, so nobody can attach a
   * password to someone else's account.
   */
  async register(input: {
    name: string;
    email: string;
    password: string;
    ip: string;
  }): Promise<CustomerUser> {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.registerPerIp, input.ip);

    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
      throw customerAuthErrors.emailTaken();
    }
    const passwordHash = await hashPassword(input.password);
    try {
      const created = await prisma.user.create({
        data: { email, name: input.name, passwordHash, role: 'CUSTOMER' },
      });
      return pick(created);
    } catch (error: unknown) {
      // Two sign-ups for one address at the same moment.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw customerAuthErrors.emailTaken();
      throw error;
    }
  }

  /**
   * Signs a customer in with email and password. One generic error covers an unknown email, a
   * wrong password, an account with no password yet, and staff or disabled accounts. After 5
   * wrong passwords for one email in 15 minutes, password sign-in for it is refused until the
   * window ends (A-35, A-111).
   */
  async login(input: { email: string; password: string; ip: string }): Promise<CustomerUser> {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.customerLoginPerIp, input.ip);
    await limiter.check(RATE_RULES.customerLoginFailuresPerEmail, email);

    const user = await prisma.user.findUnique({ where: { email } });
    const eligible = user !== null && user.isActive && user.role === 'CUSTOMER';
    const passwordOk = await verifyPassword(eligible ? user.passwordHash : null, input.password);
    if (!eligible || !passwordOk) {
      await limiter.hit(RATE_RULES.customerLoginFailuresPerEmail, email).catch(() => undefined);
      throw customerAuthErrors.invalidCredentials();
    }
    await limiter.reset(RATE_RULES.customerLoginFailuresPerEmail, email);
    return pick(user);
  }

  /**
   * Emails a single-use link to set a new password. This is also how a customer who signed up
   * with Google or an email link adds a password. Same answer whether or not the account exists,
   * and the email is sent in the background so timing reveals nothing either.
   */
  async requestPasswordReset(input: { email: string; ip: string }): Promise<void> {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.passwordResetPerIp, input.ip);
    await limiter.hit(RATE_RULES.passwordResetPerEmail, email);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive || user.role !== 'CUSTOMER') return;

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
    // The token travels in the URL fragment, which browsers never send to a server or log.
    const url = `${this.#deps.webOrigin}/reset-password#${new URLSearchParams({ token }).toString()}`;
    void this.#deps.mailer
      .send(customerPasswordResetEmail(email, url, PASSWORD_RESET_TTL_SECONDS / 60))
      .catch((error: unknown) => {
        this.#deps.logger.error({ err: error }, 'Password reset email could not be sent');
      });
  }

  /**
   * Uses a reset link once and sets the new password. Opening the link proves the customer owns
   * the address, so the email counts as verified from now on. Every session ends.
   */
  async resetPassword(input: { token: string; password: string; ip: string }): Promise<void> {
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
      if (used.count === 0) throw customerAuthErrors.resetInvalid();
      const reset = await tx.passwordReset.findUniqueOrThrow({
        where: { tokenHash },
        include: { user: { select: { isActive: true, role: true, emailVerifiedAt: true } } },
      });
      if (!reset.user.isActive || reset.user.role !== 'CUSTOMER')
        throw customerAuthErrors.resetInvalid();

      await tx.user.update({
        where: { id: reset.userId },
        data: { passwordHash, emailVerifiedAt: reset.user.emailVerifiedAt ?? now },
      });
      await tx.passwordReset.updateMany({
        where: { userId: reset.userId, usedAt: null },
        data: { usedAt: now },
      });
      await this.#deps.sessions.revokeAllForUser(reset.userId, 'PASSWORD_CHANGED', {}, tx);
    });
  }

  /** Whether the signed-in customer has a password and a linked Google account. */
  async security(userId: string): Promise<{ hasPassword: boolean; google: boolean }> {
    const user = await this.#deps.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, googleId: true },
    });
    return { hasPassword: user.passwordHash !== null, google: user.googleId !== null };
  }

  /**
   * Sets or changes the signed-in customer's password and ends their other sessions. The
   * current password is required when one exists; a Google-only account sets its first one here.
   */
  async setPassword(input: {
    userId: string;
    familyId: string;
    currentPassword?: string | undefined;
    newPassword: string;
  }): Promise<void> {
    const { prisma } = this.#deps;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: input.userId } });
    if (user.passwordHash !== null) {
      const ok = await verifyPassword(user.passwordHash, input.currentPassword ?? '');
      if (!ok) throw customerAuthErrors.wrongPassword();
    }
    const passwordHash = await hashPassword(input.newPassword);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
      await this.#deps.sessions.revokeAllForUser(
        user.id,
        'PASSWORD_CHANGED',
        { kind: 'CUSTOMER', exceptFamilyId: input.familyId },
        tx,
      );
    });
  }

  /**
   * Signs in with a Google profile. Matches by Google account first, then by verified email
   * (linking the Google account to an existing customer), else creates a customer.
   */
  async loginWithGoogle(
    profile: GoogleProfile,
  ): Promise<{ ok: true; user: CustomerUser } | { ok: false; reason: GoogleLoginFailure }> {
    const { prisma } = this.#deps;
    const now = this.#now();

    const byGoogle = await prisma.user.findUnique({ where: { googleId: profile.sub } });
    if (byGoogle) {
      if (byGoogle.role !== 'CUSTOMER' || !byGoogle.isActive)
        return { ok: false, reason: 'account_unavailable' };
      return { ok: true, user: pick(byGoogle) };
    }

    if (profile.email === null || !profile.emailVerified) {
      return { ok: false, reason: 'google_email_unverified' };
    }
    const email = normaliseEmail(profile.email);
    const user = await this.#findOrCreateByEmail(email, profile, now);
    if (!user) return { ok: false, reason: 'account_unavailable' };
    return { ok: true, user };
  }

  async #findOrCreateByEmail(
    email: string,
    google: GoogleProfile,
    now: Date,
  ): Promise<CustomerUser | null> {
    const { prisma } = this.#deps;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        if (existing.role !== 'CUSTOMER' || !existing.isActive) return null;
        if (existing.googleId !== null && existing.googleId !== google.sub) return null;
        // Sign-up sends no email, so anyone could have registered this address with a password
        // before its owner arrived with Google. Google proves the owner, so a password set on an
        // unverified account is removed and its sessions end (A-111, account pre-hijacking).
        const unverifiedPassword =
          existing.emailVerifiedAt === null && existing.passwordHash !== null;
        const updated = await prisma.$transaction(async (tx) => {
          if (unverifiedPassword) {
            await this.#deps.sessions.revokeAllForUser(existing.id, 'PASSWORD_CHANGED', {}, tx);
          }
          return tx.user.update({
            where: { id: existing.id },
            data: {
              emailVerifiedAt: existing.emailVerifiedAt ?? now,
              ...(unverifiedPassword ? { passwordHash: null } : {}),
              ...(existing.googleId === null ? { googleId: google.sub } : {}),
            },
          });
        });
        return pick(updated);
      }
      try {
        const created = await prisma.user.create({
          data: {
            email,
            name: nameFrom(google, email),
            emailVerifiedAt: now,
            googleId: google.sub,
            role: 'CUSTOMER',
          },
        });
        return pick(created);
      } catch (error: unknown) {
        // Two first sign-ins for one address at the same moment: the other one created it.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          continue;
        throw error;
      }
    }
    return null;
  }
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A Google profile without a name; the part before @ stands in until the customer edits it. */
function defaultName(email: string): string {
  return (email.split('@')[0] ?? 'Customer').slice(0, 64) || 'Customer';
}

function nameFrom(google: GoogleProfile, email: string): string {
  const fromGoogle = google.name?.trim().slice(0, 120) ?? '';
  return fromGoogle.length > 0 ? fromGoogle : defaultName(email);
}

function pick(user: { id: string; name: string; email: string | null }): CustomerUser {
  return { id: user.id, name: user.name, email: user.email };
}
