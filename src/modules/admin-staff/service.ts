/**
 * Staff accounts (FR-16, PRD roles): the admin creates staff, picks a preset that fills the
 * permission toggles, switches any toggle per account, and deactivates accounts. Every change is
 * audited (FR-18). Permissions are read on every request, so a change applies at once.
 */
import type { Actor } from '../../domain/actor.js';
import { PRESET_PERMISSIONS, type Permission, type StaffPreset } from '../../domain/permissions.js';
import { Prisma } from '../../generated/prisma/client.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import type { TwoFactorService } from '../auth/two-factor-service.js';
import type { SessionService } from '../auth/session-service.js';
import type { Mailer } from '../mail/mailer.js';
import { staffInviteEmail } from '../mail/templates.js';

/** How long an invitation link works (A-78). Password resets stay at 30 minutes. */
export const INVITE_TTL_HOURS = 72;
const PAGE_SIZE = 50;

export const staffErrors = {
  notFound: () => new AppError(404, 'NOT_FOUND', 'Staff account not found'),
  emailTaken: () => new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists'),
  adminFixed: () =>
    new AppError(409, 'ADMIN_HAS_ALL_PERMISSIONS', 'The admin account always has every permission'),
  notYourself: () =>
    new AppError(409, 'CANNOT_CHANGE_SELF', 'You cannot deactivate your own account'),
  lastAdmin: () =>
    new AppError(409, 'LAST_ADMIN', 'The shop must keep at least one active admin account'),
  resetOwnTwoFactor: () =>
    new AppError(
      409,
      'CANNOT_CHANGE_SELF',
      'You cannot reset your own two-step sign-in. Another admin can, or use the server command.',
    ),
  twoFactorNotOn: () =>
    new AppError(409, 'TWO_FACTOR_NOT_ON', 'Two-step sign-in is not on for this account'),
};

export interface StaffDeps {
  prisma: PrismaClient;
  sessions: SessionService;
  mailer: Mailer;
  logger: Logger;
  webOrigin: string;
  twoFactor: TwoFactorService;
  now: () => Date;
}

const staffSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  staffPreset: true,
  isActive: true,
  passwordHash: true,
  totpEnabledAt: true,
  createdAt: true,
  permissions: { select: { permission: true } },
  sessions: {
    where: { kind: 'ADMIN' as const },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
    select: { createdAt: true },
  },
} satisfies Prisma.UserSelect;

type StaffRow = Prisma.UserGetPayload<{ select: typeof staffSelect }>;

function toStaff(u: StaffRow) {
  return {
    id: u.id,
    name: u.name,
    email: u.email ?? '',
    role: u.role === 'ADMIN' ? ('ADMIN' as const) : ('STAFF' as const),
    preset: u.staffPreset,
    isActive: u.isActive,
    /** False until the person has chosen a password from the invitation. */
    passwordSet: u.passwordHash !== null,
    twoFactorEnabled: u.totpEnabledAt !== null,
    permissions: u.permissions.map((p) => p.permission).sort(),
    lastSignInAt: u.sessions[0]?.createdAt.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

export type StaffView = ReturnType<typeof toStaff>;

export async function listStaff(prisma: PrismaClient): Promise<StaffView[]> {
  const rows = await prisma.user.findMany({
    where: { role: { in: ['ADMIN', 'STAFF'] } },
    select: staffSelect,
    orderBy: [{ isActive: 'desc' }, { role: 'asc' }, { name: 'asc' }],
  });
  return rows.map(toStaff);
}

export async function getStaff(db: PrismaClient | Tx, id: string): Promise<StaffView> {
  const row = await db.user.findFirst({
    where: { id, role: { in: ['ADMIN', 'STAFF'] } },
    select: staffSelect,
  });
  if (!row) throw staffErrors.notFound();
  return toStaff(row);
}

async function setPermissions(
  tx: Tx,
  userId: string,
  wanted: readonly Permission[],
  actor: Actor,
  requestId: string | undefined,
): Promise<void> {
  const current = new Set(
    (await tx.staffPermission.findMany({ where: { userId }, select: { permission: true } })).map(
      (p) => p.permission,
    ),
  );
  const target = new Set(wanted);
  const granted = [...target].filter((p) => !current.has(p)).sort();
  const revoked = [...current].filter((p) => !target.has(p)).sort();
  if (revoked.length > 0) {
    await tx.staffPermission.deleteMany({ where: { userId, permission: { in: revoked } } });
  }
  if (granted.length > 0) {
    await tx.staffPermission.createMany({
      data: granted.map((permission) => ({ userId, permission, grantedById: actor.id ?? userId })),
    });
  }
  if (granted.length > 0 || revoked.length > 0) {
    await writeAudit(tx, {
      actor,
      action: 'staff.permission.change',
      entity: 'User',
      entityId: userId,
      before: { permissions: [...current].sort() },
      after: { permissions: [...target].sort(), granted, revoked },
      requestId: requestId ?? null,
    });
  }
}

export class StaffAdminService {
  constructor(private readonly deps: StaffDeps) {}

  /** Creates a staff account without a password and emails a link to choose one. */
  async create(
    input: { name: string; email: string; preset: StaffPreset; permissions?: Permission[] },
    actor: Actor,
    requestId?: string,
  ): Promise<StaffView> {
    const { prisma } = this.deps;
    const permissions = input.permissions ?? [...PRESET_PERMISSIONS[input.preset]];
    let token = '';
    const user = await prisma
      .$transaction(async (tx) => {
        const created = await tx.user.create({
          data: { name: input.name, email: input.email, role: 'STAFF', staffPreset: input.preset },
        });
        await writeAudit(tx, {
          actor,
          action: 'staff.account.create',
          entity: 'User',
          entityId: created.id,
          after: { role: 'STAFF', preset: input.preset },
          requestId: requestId ?? null,
        });
        await setPermissions(tx, created.id, permissions, actor, requestId);
        token = await this.#newInviteToken(tx, created.id);
        return created;
      })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw staffErrors.emailTaken();
        }
        throw error;
      });
    this.#sendInvite(input.email, token);
    return getStaff(prisma, user.id);
  }

  /** A new invitation link (the old ones stop working), for staff who have not set a password. */
  async resendInvite(id: string, actor: Actor, requestId?: string): Promise<void> {
    const { prisma } = this.deps;
    const staff = await getStaff(prisma, id);
    if (staff.role === 'ADMIN' || !staff.isActive) throw staffErrors.notFound();
    const token = await prisma.$transaction(async (tx) => {
      await tx.passwordReset.updateMany({
        where: { userId: id, usedAt: null },
        data: { usedAt: this.deps.now() },
      });
      await writeAudit(tx, {
        actor,
        action: 'staff.invite.send',
        entity: 'User',
        entityId: id,
        requestId: requestId ?? null,
      });
      return this.#newInviteToken(tx, id);
    });
    this.#sendInvite(staff.email, token);
  }

  async update(
    id: string,
    input: {
      name?: string | undefined;
      preset?: StaffPreset | undefined;
      permissions?: Permission[] | undefined;
    },
    actor: Actor,
    requestId?: string,
  ): Promise<StaffView> {
    const { prisma } = this.deps;
    return prisma.$transaction(async (tx) => {
      const before = await getStaff(tx, id);
      if (before.role === 'ADMIN' && (input.permissions || input.preset))
        throw staffErrors.adminFixed();
      if (
        (input.name !== undefined && input.name !== before.name) ||
        (input.preset !== undefined && input.preset !== before.preset)
      ) {
        await tx.user.update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.preset !== undefined ? { staffPreset: input.preset } : {}),
          },
        });
        await writeAudit(tx, {
          actor,
          action: 'staff.account.update',
          entity: 'User',
          entityId: id,
          before: { preset: before.preset },
          after: {
            preset: input.preset ?? before.preset,
            renamed: input.name !== undefined && input.name !== before.name,
          },
          requestId: requestId ?? null,
        });
      }
      if (input.permissions) await setPermissions(tx, id, input.permissions, actor, requestId);
      return getStaff(tx, id);
    });
  }

  /** Switches an account off (signs it out everywhere) or back on. */
  async setActive(
    id: string,
    active: boolean,
    actor: Actor,
    requestId?: string,
  ): Promise<StaffView> {
    const { prisma, sessions } = this.deps;
    if (!active && actor.id === id) throw staffErrors.notYourself();
    return prisma.$transaction(async (tx) => {
      // Serialise admin changes so two admins cannot deactivate each other at once.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('staff.active'))`;
      const before = await getStaff(tx, id);
      if (before.isActive === active) return before;
      if (!active && before.role === 'ADMIN') {
        const admins = await tx.user.count({ where: { role: 'ADMIN', isActive: true } });
        if (admins <= 1) throw staffErrors.lastAdmin();
      }
      await tx.user.update({ where: { id }, data: { isActive: active } });
      if (!active) await sessions.revokeAllForUser(id, 'ACCOUNT_DISABLED', {}, tx);
      await writeAudit(tx, {
        actor,
        action: active ? 'staff.account.reactivate' : 'staff.account.deactivate',
        entity: 'User',
        entityId: id,
        before: { isActive: before.isActive },
        after: { isActive: active },
        requestId: requestId ?? null,
      });
      return getStaff(tx, id);
    });
  }

  /**
   * Clears someone else's two-step sign-in after a lost phone (A-110). Staff managers may reset
   * staff; only an admin may reset another admin. The person is signed out everywhere.
   */
  async resetTwoFactor(
    id: string,
    actor: Actor,
    actorIsAdmin: boolean,
    requestId?: string,
  ): Promise<StaffView> {
    if (actor.id === id) throw staffErrors.resetOwnTwoFactor();
    return this.deps.prisma.$transaction(async (tx) => {
      const before = await getStaff(tx, id);
      if (before.role === 'ADMIN' && !actorIsAdmin) throw staffErrors.notFound();
      if (!before.twoFactorEnabled) throw staffErrors.twoFactorNotOn();
      await this.deps.twoFactor.reset(tx, id, actor, requestId ?? null);
      return getStaff(tx, id);
    });
  }

  async #newInviteToken(tx: Tx, userId: string): Promise<string> {
    const token = randomToken();
    const now = this.deps.now();
    await tx.passwordReset.create({
      data: {
        userId,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(now.getTime() + INVITE_TTL_HOURS * 3_600_000),
        createdAt: now,
      },
    });
    return token;
  }

  #sendInvite(email: string, token: string): void {
    const url = `${this.deps.webOrigin}/admin/reset-password#${new URLSearchParams({ token }).toString()}`;
    void this.deps.mailer
      .send(staffInviteEmail(email, url, INVITE_TTL_HOURS))
      .catch((error: unknown) => {
        this.deps.logger.error({ err: error }, 'Staff invitation email could not be sent');
      });
  }
}

/** Staff activity history (FR-18): what one person did, newest first. */
export async function staffActivity(prisma: PrismaClient, id: string, page: number) {
  await getStaff(prisma, id);
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where: { actorId: id },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true, action: true, entity: true, entityId: true, createdAt: true },
    }),
    prisma.auditLog.count({ where: { actorId: id } }),
  ]);
  return {
    items: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    total,
    page,
    pageSize: PAGE_SIZE,
  };
}
