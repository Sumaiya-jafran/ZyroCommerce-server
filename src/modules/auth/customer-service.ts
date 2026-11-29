import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient } from '../../lib/prisma.js';
import type { RateLimiter } from '../../lib/rate-limit.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Mailer } from '../mail/mailer.js';
import { magicLinkEmail } from '../mail/templates.js';
import type { GoogleProfile } from './google.js';
import { MAGIC_LINK_TTL_SECONDS, RATE_RULES } from './policy.js';
import { safeReturnTo } from './return-to.js';

export interface CustomerUser {
  id: string;
  name: string;
  email: string | null;
}

export const customerAuthErrors = {
  linkInvalid: () =>
    new AppError(
      400,
      'LINK_INVALID',
      'This sign-in link is invalid or has expired. Please ask for a new one.',
    ),
};

/** Why a Google sign-in was refused. Sent to the storefront as ?error=<code>. */
export type GoogleLoginFailure = 'google_email_unverified' | 'account_unavailable';

export interface CustomerAuthDeps {
  prisma: PrismaClient;
  mailer: Mailer;
  limiter: RateLimiter;
  logger: Logger;
  webOrigin: string;
  now?: () => Date;
}

/** Customer sign-in by email link or Google (decisions.md A-08). Customers have no passwords. */
export class CustomerAuthService {
  readonly #deps: CustomerAuthDeps;
  readonly #now: () => Date;

  constructor(deps: CustomerAuthDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  /**
   * Emails a single-use sign-in link. The answer is the same whether or not an account exists,
   * and the email is sent in the background, so neither the response nor its timing tells a
   * caller anything about the address.
   */
  async requestEmailLink(input: {
    email: string;
    returnTo?: string | undefined;
    ip: string;
  }): Promise<void> {
    const { prisma, limiter } = this.#deps;
    const email = normaliseEmail(input.email);
    await limiter.hit(RATE_RULES.magicLinkPerIp, input.ip);
    await limiter.hit(RATE_RULES.magicLinkPerEmail, email);

    const existing = await prisma.user.findUnique({
      where: { email },
      select: { role: true, isActive: true },
    });
    // Staff and disabled accounts cannot sign in to the storefront. They get no email.
    if (existing && (existing.role !== 'CUSTOMER' || !existing.isActive)) return;

    const token = randomToken();
    const now = this.#now();
    await prisma.magicLinkToken.create({
      data: {
        email,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(now.getTime() + MAGIC_LINK_TTL_SECONDS * 1000),
        createdAt: now,
      },
    });

    // The token travels in the URL fragment, which browsers never send to a server or log.
    const fragment = new URLSearchParams({ token, returnTo: safeReturnTo(input.returnTo) });
    const url = `${this.#deps.webOrigin}/auth/verify#${fragment.toString()}`;
    const message = magicLinkEmail(email, url, MAGIC_LINK_TTL_SECONDS / 60);
    void this.#deps.mailer.send(message).catch((error: unknown) => {
      this.#deps.logger.error({ err: error }, 'Sign-in email could not be sent');
    });
  }

  /** Uses a sign-in link once. Creates the customer account on first sign-in. */
  async verifyEmailLink(input: { token: string; ip: string }): Promise<CustomerUser> {
    const { prisma, limiter } = this.#deps;
    await limiter.hit(RATE_RULES.verifyPerIp, input.ip);
    const now = this.#now();
    const tokenHash = sha256Hex(input.token);

    // Single use: only one request can flip usedAt from null.
    const used = await prisma.magicLinkToken.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (used.count === 0) throw customerAuthErrors.linkInvalid();
    const record = await prisma.magicLinkToken.findUniqueOrThrow({ where: { tokenHash } });

    const user = await this.#findOrCreateByEmail(record.email, null, now);
    if (!user) throw customerAuthErrors.linkInvalid();

    // Older links for this address stop working once one has been used.
    await prisma.magicLinkToken.updateMany({
      where: { email: record.email, usedAt: null },
      data: { usedAt: now },
    });
    return user;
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
    google: GoogleProfile | null,
    now: Date,
  ): Promise<CustomerUser | null> {
    const { prisma } = this.#deps;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        if (existing.role !== 'CUSTOMER' || !existing.isActive) return null;
        if (google && existing.googleId !== null && existing.googleId !== google.sub) return null;
        const updated = await prisma.user.update({
          where: { id: existing.id },
          data: {
            emailVerifiedAt: existing.emailVerifiedAt ?? now,
            ...(google && existing.googleId === null ? { googleId: google.sub } : {}),
          },
        });
        return pick(updated);
      }
      try {
        const created = await prisma.user.create({
          data: {
            email,
            name: nameFrom(google, email),
            emailVerifiedAt: now,
            googleId: google?.sub ?? null,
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

/** First sign-in by email has no name yet; the part before @ stands in until the customer edits it. */
function defaultName(email: string): string {
  return (email.split('@')[0] ?? 'Customer').slice(0, 64) || 'Customer';
}

function nameFrom(google: GoogleProfile | null, email: string): string {
  const fromGoogle = google?.name?.trim().slice(0, 120) ?? '';
  return fromGoogle.length > 0 ? fromGoogle : defaultName(email);
}

function pick(user: { id: string; name: string; email: string | null }): CustomerUser {
  return { id: user.id, name: user.name, email: user.email };
}
