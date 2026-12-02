import { randomUUID } from 'node:crypto';

import { randomToken, sha256Hex } from '../../lib/crypto.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import type { SessionKind } from '../../generated/prisma/enums.js';
import type { AccessTokenCodec } from './access-token.js';
import { ROTATION_GRACE_SECONDS, SESSION_POLICY } from './policy.js';

export interface IssuedSession {
  sessionId: string;
  familyId: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  /** Absolute end of the session. */
  expiresAt: Date;
}

export type RefreshResult =
  | { ok: true; issued: IssuedSession }
  /** A parallel refresh just rotated this token; the caller should retry with its new cookie. */
  | { ok: false; code: 'REFRESH_CONFLICT' }
  | { ok: false; code: 'SESSION_INVALID' };

export type RevokeReason =
  | 'ROTATED'
  | 'LOGOUT'
  | 'REVOKED_BY_USER'
  | 'REUSE_DETECTED'
  | 'EXPIRED'
  | 'PASSWORD_CHANGED'
  | 'ACCOUNT_DISABLED'
  /** Two-step sign-in was switched on, off or reset (A-110). */
  | 'TWO_FACTOR_CHANGED';

export interface ActiveSession {
  familyId: string;
  signedInAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  userAgent: string | null;
}

const USER_AGENT_MAX = 256;

/**
 * Sessions are rows in PostgreSQL (D-05). A sign-in starts a "family"; each refresh revokes the
 * current row and creates the next one with a new refresh token. Presenting an already-rotated
 * token (outside a short grace window for parallel tabs) means it was copied, so the whole family
 * is revoked.
 */
export class SessionService {
  readonly #prisma: PrismaClient;
  readonly #codec: AccessTokenCodec;
  readonly #now: () => Date;

  constructor(prisma: PrismaClient, codec: AccessTokenCodec, now: () => Date = () => new Date()) {
    this.#prisma = prisma;
    this.#codec = codec;
    this.#now = now;
  }

  async create(
    input: { userId: string; kind: SessionKind; userAgent?: string | undefined },
    db: Tx | PrismaClient = this.#prisma,
  ): Promise<IssuedSession> {
    const now = this.#now();
    const policy = SESSION_POLICY[input.kind];
    const expiresAt = new Date(now.getTime() + policy.absoluteSeconds * 1000);
    return this.#insert(db, {
      userId: input.userId,
      kind: input.kind,
      familyId: randomUUID(),
      userAgent: input.userAgent,
      expiresAt,
      now,
    });
  }

  async refresh(
    kind: SessionKind,
    refreshToken: string,
    userAgent?: string,
  ): Promise<RefreshResult> {
    const now = this.#now();
    const session = await this.#prisma.session.findUnique({
      where: { refreshTokenHash: sha256Hex(refreshToken) },
      include: { user: { select: { isActive: true, role: true } } },
    });
    if (session?.kind !== kind) return { ok: false, code: 'SESSION_INVALID' };

    if (session.revokedAt !== null) {
      if (session.revokedReason === 'ROTATED') {
        const ageMs = now.getTime() - session.revokedAt.getTime();
        if (ageMs <= ROTATION_GRACE_SECONDS * 1000) return { ok: false, code: 'REFRESH_CONFLICT' };
        await this.revokeFamily(session.familyId, 'REUSE_DETECTED');
      }
      return { ok: false, code: 'SESSION_INVALID' };
    }
    if (session.expiresAt <= now || session.idleExpiresAt <= now) {
      await this.revokeFamily(session.familyId, 'EXPIRED');
      return { ok: false, code: 'SESSION_INVALID' };
    }
    if (!session.user.isActive || !roleFits(kind, session.user.role)) {
      await this.revokeFamily(session.familyId, 'ACCOUNT_DISABLED');
      return { ok: false, code: 'SESSION_INVALID' };
    }

    return this.#prisma.$transaction(async (tx): Promise<RefreshResult> => {
      // Compare-and-set: only one of two parallel refreshes can rotate this row.
      const rotated = await tx.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'ROTATED' },
      });
      if (rotated.count === 0) return { ok: false, code: 'REFRESH_CONFLICT' };
      const issued = await this.#insert(tx, {
        userId: session.userId,
        kind,
        familyId: session.familyId,
        userAgent: userAgent ?? session.userAgent ?? undefined,
        expiresAt: session.expiresAt,
        now,
      });
      return { ok: true, issued };
    });
  }

  /** Revokes every live row of a sign-in. Returns true if something was revoked. */
  async revokeFamily(
    familyId: string,
    reason: RevokeReason,
    db: Tx | PrismaClient = this.#prisma,
  ): Promise<boolean> {
    const result = await db.session.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: this.#now(), revokedReason: reason },
    });
    return result.count > 0;
  }

  async revokeAllForUser(
    userId: string,
    reason: RevokeReason,
    options: { kind?: SessionKind; exceptFamilyId?: string } = {},
    db: Tx | PrismaClient = this.#prisma,
  ): Promise<number> {
    const result = await db.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.exceptFamilyId ? { familyId: { not: options.exceptFamilyId } } : {}),
      },
      data: { revokedAt: this.#now(), revokedReason: reason },
    });
    return result.count;
  }

  /** The family a refresh token belongs to, if it is one of this kind. */
  async familyOfRefreshToken(refreshToken: string, kind: SessionKind): Promise<string | null> {
    const row = await this.#prisma.session.findUnique({
      where: { refreshTokenHash: sha256Hex(refreshToken) },
      select: { familyId: true, kind: true },
    });
    return row?.kind === kind ? row.familyId : null;
  }

  async familyBelongsTo(familyId: string, userId: string, kind: SessionKind): Promise<boolean> {
    const row = await this.#prisma.session.findFirst({
      where: { familyId, userId, kind },
      select: { id: true },
    });
    return row !== null;
  }

  async listActive(userId: string, kind: SessionKind): Promise<ActiveSession[]> {
    const now = this.#now();
    const rows = await this.#prisma.session.findMany({
      where: {
        userId,
        kind,
        revokedAt: null,
        expiresAt: { gt: now },
        idleExpiresAt: { gt: now },
      },
      orderBy: { lastUsedAt: 'desc' },
    });
    if (rows.length === 0) return [];
    const starts = await this.#prisma.session.groupBy({
      by: ['familyId'],
      where: { familyId: { in: rows.map((row) => row.familyId) } },
      _min: { createdAt: true },
    });
    const startOf = new Map(starts.map((s) => [s.familyId, s._min.createdAt]));
    return rows.map((row) => ({
      familyId: row.familyId,
      signedInAt: startOf.get(row.familyId) ?? row.createdAt,
      lastUsedAt: row.lastUsedAt,
      expiresAt: row.expiresAt,
      userAgent: row.userAgent,
    }));
  }

  async #insert(
    db: Tx | PrismaClient,
    input: {
      userId: string;
      kind: SessionKind;
      familyId: string;
      userAgent: string | undefined;
      expiresAt: Date;
      now: Date;
    },
  ): Promise<IssuedSession> {
    const policy = SESSION_POLICY[input.kind];
    const refreshToken = randomToken();
    const idleExpiresAt = new Date(
      Math.min(input.now.getTime() + policy.idleSeconds * 1000, input.expiresAt.getTime()),
    );
    const row = await db.session.create({
      data: {
        userId: input.userId,
        kind: input.kind,
        familyId: input.familyId,
        refreshTokenHash: sha256Hex(refreshToken),
        userAgent: input.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
        lastUsedAt: input.now,
        idleExpiresAt,
        expiresAt: input.expiresAt,
        createdAt: input.now,
      },
    });
    const accessExp = Math.min(
      Math.floor(input.now.getTime() / 1000) + policy.accessTtlSeconds,
      Math.floor(input.expiresAt.getTime() / 1000),
    );
    return {
      sessionId: row.id,
      familyId: row.familyId,
      userId: row.userId,
      accessToken: this.#codec.sign({
        sessionId: row.id,
        userId: row.userId,
        kind: input.kind,
        exp: accessExp,
      }),
      refreshToken,
      expiresAt: row.expiresAt,
    };
  }
}

/** Customer sessions belong to customers; admin sessions to staff and the admin. */
export function roleFits(kind: SessionKind, role: string): boolean {
  return kind === 'CUSTOMER' ? role === 'CUSTOMER' : role === 'STAFF' || role === 'ADMIN';
}
