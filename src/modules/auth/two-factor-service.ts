import { randomBytes } from 'node:crypto';

import { staffActor, type Actor } from '../../domain/actor.js';
import { deriveKey, hmacBase64Url, randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import { writeAudit } from '../audit/service.js';
import { TWO_FACTOR_FAILURES_PER_USER, TWO_FACTOR_POLICY } from './policy.js';
import type { IssuedSession, SessionService } from './session-service.js';
import { base32Encode, matchTotp, newTotpSecret, otpauthUrl, TotpSecretBox } from './totp.js';

export const twoFactorErrors = {
  challengeInvalid: () =>
    new AppError(
      401,
      'TWO_FACTOR_CHALLENGE_INVALID',
      'This sign-in has expired. Enter your email and password again.',
    ),
  codeInvalid: () =>
    new AppError(400, 'TWO_FACTOR_CODE_INVALID', 'That code is not right. Try the newest code.'),
  alreadyOn: () =>
    new AppError(409, 'TWO_FACTOR_ALREADY_ON', 'Two-step sign-in is already on for this account'),
  notOn: () =>
    new AppError(409, 'TWO_FACTOR_NOT_ON', 'Two-step sign-in is not on for this account'),
  setupExpired: () =>
    new AppError(
      409,
      'TWO_FACTOR_SETUP_EXPIRED',
      'The set-up took too long. Start again to get a new QR code.',
    ),
  required: () =>
    new AppError(
      403,
      'TWO_FACTOR_REQUIRED',
      'Two-step sign-in must stay on for the admin account. Ask for a reset if you lost your phone.',
    ),
};

/** The issuer name authenticator apps show next to the account. */
export const TOTP_ISSUER = 'ZyroCommerce';

export interface TwoFactorDeps {
  prisma: PrismaClient;
  sessions: SessionService;
  limiter: RateLimiter;
  secret: string;
  /** Admin accounts must use two-step sign-in (A-110). Off only for local work and tests. */
  adminRequired: boolean;
  now: () => Date;
}

type CodeKind = 'app' | 'recovery';

/** "abcde-fghij": 50 random bits, letters and digits that are easy to read back. */
function newRecoveryCode(): string {
  const text = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
  return `${text.slice(0, 5)}-${text.slice(5)}`;
}

/** Codes are compared without case, spaces or dashes. */
function normaliseRecoveryCode(code: string): string {
  return code.replace(/[\s-]/g, '').toLowerCase();
}

/**
 * Two-step sign-in for admin and staff (R2-7, FR-R2-26 to 29, A-110): codes from an
 * authenticator app, with one-time backup codes.
 */
export class TwoFactorService {
  readonly #deps: TwoFactorDeps;
  readonly #box: TotpSecretBox;
  readonly #recoveryKey: Buffer;

  constructor(deps: TwoFactorDeps) {
    this.#deps = deps;
    this.#box = new TotpSecretBox(deps.secret);
    this.#recoveryKey = deriveKey(deps.secret, 'recovery-code:v1');
  }

  get adminRequired(): boolean {
    return this.#deps.adminRequired;
  }

  #hashRecovery(code: string): string {
    return hmacBase64Url(this.#recoveryKey, normaliseRecoveryCode(code));
  }

  async status(userId: string) {
    const user = await this.#deps.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { role: true, totpEnabledAt: true },
    });
    const recoveryCodesLeft = await this.#deps.prisma.twoFactorRecoveryCode.count({
      where: { userId, usedAt: null },
    });
    return {
      enabled: user.totpEnabledAt !== null,
      enabledAt: user.totpEnabledAt?.toISOString() ?? null,
      required: this.#deps.adminRequired && user.role === 'ADMIN',
      recoveryCodesLeft: user.totpEnabledAt ? recoveryCodesLeft : 0,
    };
  }

  /** Makes a new secret for the account to scan. Nothing changes until a code confirms it. */
  async startSetup(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const { prisma } = this.#deps;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.totpEnabledAt) throw twoFactorErrors.alreadyOn();
    const secret = newTotpSecret();
    await prisma.user.update({
      where: { id: userId },
      data: { totpPendingEnc: this.#box.seal(secret), totpPendingAt: this.#deps.now() },
    });
    return { secret, otpauthUrl: otpauthUrl(secret, user.email ?? user.name, TOTP_ISSUER) };
  }

  /**
   * Turns two-step sign-in on with the first code from the app. Returns the backup codes, which
   * are shown once. Other sessions of the account are signed out.
   */
  async confirmSetup(input: {
    userId: string;
    familyId: string;
    code: string;
    requestId?: string | undefined;
  }): Promise<string[]> {
    const { prisma, limiter } = this.#deps;
    const now = this.#deps.now();
    await limiter.check(TWO_FACTOR_FAILURES_PER_USER, input.userId);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: input.userId } });
    if (user.totpEnabledAt) throw twoFactorErrors.alreadyOn();
    const startedAt = user.totpPendingAt?.getTime() ?? 0;
    if (
      !user.totpPendingEnc ||
      now.getTime() - startedAt > TWO_FACTOR_POLICY.setupTtlSeconds * 1000
    ) {
      throw twoFactorErrors.setupExpired();
    }
    const secret = this.#box.open(user.totpPendingEnc);
    const step = matchTotp(secret, input.code.trim(), now, null);
    if (step === null) {
      await limiter.hit(TWO_FACTOR_FAILURES_PER_USER, input.userId).catch(() => undefined);
      throw twoFactorErrors.codeInvalid();
    }
    return prisma.$transaction(async (tx) => {
      const done = await tx.user.updateMany({
        where: { id: user.id, totpEnabledAt: null, totpPendingEnc: user.totpPendingEnc },
        data: {
          totpSecretEnc: user.totpPendingEnc,
          totpEnabledAt: now,
          totpLastStep: step,
          totpPendingEnc: null,
          totpPendingAt: null,
        },
      });
      if (done.count === 0) throw twoFactorErrors.alreadyOn();
      const codes = await this.#replaceRecoveryCodes(tx, user.id, now);
      await this.#deps.sessions.revokeAllForUser(
        user.id,
        'TWO_FACTOR_CHANGED',
        { exceptFamilyId: input.familyId },
        tx,
      );
      await writeAudit(tx, {
        actor: staffActor(user.id),
        action: 'staff.two_factor.enable',
        entity: 'User',
        entityId: user.id,
        requestId: input.requestId ?? null,
      });
      return codes;
    });
  }

  /** New backup codes; the old ones stop working. Needs a code from the app. */
  async regenerateRecoveryCodes(input: {
    userId: string;
    code: string;
    requestId?: string | undefined;
  }): Promise<string[]> {
    const now = this.#deps.now();
    return this.#deps.prisma.$transaction(async (tx) => {
      await this.#requireCode(tx, input.userId, input.code, now, ['app']);
      const codes = await this.#replaceRecoveryCodes(tx, input.userId, now);
      await writeAudit(tx, {
        actor: staffActor(input.userId),
        action: 'staff.two_factor.recovery_codes',
        entity: 'User',
        entityId: input.userId,
        requestId: input.requestId ?? null,
      });
      return codes;
    });
  }

  /** Staff may switch it off with a code. The admin may not while it is required. */
  async disable(input: {
    userId: string;
    familyId: string;
    code: string;
    requestId?: string | undefined;
  }): Promise<void> {
    const now = this.#deps.now();
    const user = await this.#deps.prisma.user.findUniqueOrThrow({ where: { id: input.userId } });
    if (!user.totpEnabledAt) throw twoFactorErrors.notOn();
    if (this.#deps.adminRequired && user.role === 'ADMIN') throw twoFactorErrors.required();
    await this.#deps.prisma.$transaction(async (tx) => {
      await this.#requireCode(tx, input.userId, input.code, now, ['app', 'recovery']);
      await this.#clear(tx, input.userId);
      await this.#deps.sessions.revokeAllForUser(
        input.userId,
        'TWO_FACTOR_CHANGED',
        { exceptFamilyId: input.familyId },
        tx,
      );
      await writeAudit(tx, {
        actor: staffActor(input.userId),
        action: 'staff.two_factor.disable',
        entity: 'User',
        entityId: input.userId,
        requestId: input.requestId ?? null,
      });
    });
  }

  /**
   * Clears another account's two-step sign-in (lost phone) and signs it out everywhere. The
   * account sets it up again at its next sign-in. Callers check who may do this.
   */
  async reset(db: Tx, targetId: string, actor: Actor, requestId: string | null): Promise<void> {
    await this.#clear(db, targetId);
    await this.#deps.sessions.revokeAllForUser(targetId, 'TWO_FACTOR_CHANGED', {}, db);
    await writeAudit(db, {
      actor,
      action: 'staff.two_factor.reset',
      entity: 'User',
      entityId: targetId,
      requestId,
    });
  }

  /** Called after a correct password when the account has two-step sign-in on. */
  async createChallenge(userId: string): Promise<string> {
    const token = randomToken();
    const now = this.#deps.now();
    await this.#deps.prisma.staffLoginChallenge.create({
      data: {
        userId,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(now.getTime() + TWO_FACTOR_POLICY.challengeTtlSeconds * 1000),
        createdAt: now,
      },
    });
    return token;
  }

  /** The second sign-in step: a code from the app or a backup code. Issues the session. */
  async completeChallenge(input: {
    challenge: string;
    code: string;
    userAgent?: string | undefined;
    requestId?: string | undefined;
  }): Promise<{ issued: IssuedSession; userId: string }> {
    const { prisma, limiter } = this.#deps;
    const now = this.#deps.now();
    const tokenHash = sha256Hex(input.challenge);
    const challenge = await prisma.staffLoginChallenge.findUnique({
      where: { tokenHash },
      include: { user: { select: { isActive: true, role: true } } },
    });
    if (
      challenge?.usedAt !== null ||
      challenge.expiresAt <= now ||
      challenge.attempts >= TWO_FACTOR_POLICY.challengeAttempts ||
      !challenge.user.isActive ||
      challenge.user.role === 'CUSTOMER'
    ) {
      throw twoFactorErrors.challengeInvalid();
    }
    await limiter.check(TWO_FACTOR_FAILURES_PER_USER, challenge.userId);

    const result = await prisma
      .$transaction(async (tx) => {
        const kind = await this.#requireCode(tx, challenge.userId, input.code, now, [
          'app',
          'recovery',
        ]);
        const used = await tx.staffLoginChallenge.updateMany({
          where: { id: challenge.id, usedAt: null },
          data: { usedAt: now },
        });
        if (used.count === 0) throw twoFactorErrors.challengeInvalid();
        const issued = await this.#deps.sessions.create(
          { userId: challenge.userId, kind: 'ADMIN', userAgent: input.userAgent },
          tx,
        );
        await writeAudit(tx, {
          actor: staffActor(challenge.userId),
          action: 'staff.session.login',
          entity: 'User',
          entityId: challenge.userId,
          after: { twoFactor: kind },
          requestId: input.requestId ?? null,
        });
        return { issued, userId: challenge.userId };
      })
      .catch(async (error: unknown) => {
        if (error instanceof AppError && error.code === 'TWO_FACTOR_CODE_INVALID') {
          await prisma.staffLoginChallenge.update({
            where: { id: challenge.id },
            data: { attempts: { increment: 1 } },
          });
          await limiter.hit(TWO_FACTOR_FAILURES_PER_USER, challenge.userId).catch(() => undefined);
        }
        throw error;
      });
    return result;
  }

  /**
   * Checks a code and uses it up: an app code moves the last accepted step forward, a backup
   * code is marked used. Both are conditional updates, so two requests cannot use one code.
   */
  async #requireCode(
    tx: Tx,
    userId: string,
    rawCode: string,
    now: Date,
    allowed: readonly CodeKind[],
  ): Promise<CodeKind> {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.totpEnabledAt || !user.totpSecretEnc) throw twoFactorErrors.notOn();
    const code = rawCode.trim();
    if (allowed.includes('app') && /^\d{6}$/.test(code.replace(/\s/g, ''))) {
      const step = matchTotp(
        this.#box.open(user.totpSecretEnc),
        code.replace(/\s/g, ''),
        now,
        user.totpLastStep,
      );
      if (step !== null) {
        const moved = await tx.user.updateMany({
          where: {
            id: userId,
            OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }],
          },
          data: { totpLastStep: step },
        });
        if (moved.count === 1) return 'app';
      }
      throw twoFactorErrors.codeInvalid();
    }
    if (allowed.includes('recovery') && normaliseRecoveryCode(code).length === 10) {
      const used = await tx.twoFactorRecoveryCode.updateMany({
        where: { userId, codeHash: this.#hashRecovery(code), usedAt: null },
        data: { usedAt: now },
      });
      if (used.count === 1) return 'recovery';
    }
    throw twoFactorErrors.codeInvalid();
  }

  async #replaceRecoveryCodes(tx: Tx, userId: string, now: Date): Promise<string[]> {
    await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
    const codes = Array.from({ length: TWO_FACTOR_POLICY.recoveryCodeCount }, newRecoveryCode);
    await tx.twoFactorRecoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: this.#hashRecovery(code), createdAt: now })),
    });
    return codes;
  }

  async #clear(tx: Tx, userId: string): Promise<void> {
    await clearTwoFactor(tx, userId);
  }
}

/** Removes an account's two-step sign-in, backup codes and open sign-in challenges. */
export async function clearTwoFactor(tx: Tx, userId: string): Promise<void> {
  await tx.user.update({
    where: { id: userId },
    data: {
      totpSecretEnc: null,
      totpEnabledAt: null,
      totpLastStep: null,
      totpPendingEnc: null,
      totpPendingAt: null,
    },
  });
  await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
  await tx.staffLoginChallenge.deleteMany({ where: { userId } });
}
