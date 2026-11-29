import type { Prisma } from '../../generated/prisma/client.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';

const PAGE_SIZE = 50;
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

export interface AuditQuery {
  action?: string | undefined;
  entity?: string | undefined;
  entityId?: string | undefined;
  actorId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page: number;
}

const dhakaDay = (day: string, plusDays = 0) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - DHAKA_OFFSET_MS + plusDays * 86_400_000);

export async function searchAudit(prisma: PrismaClient, query: AuditQuery) {
  const createdAt: Prisma.DateTimeFilter = {};
  if (query.from) createdAt.gte = dhakaDay(query.from);
  if (query.to) createdAt.lt = dhakaDay(query.to, 1);
  if (createdAt.gte && createdAt.lt && createdAt.gte >= createdAt.lt) {
    throw new AppError(422, 'INVALID_RANGE', 'The start date must be on or before the end date');
  }
  const where: Prisma.AuditLogWhereInput = {
    ...(query.action ? { action: { startsWith: query.action } } : {}),
    ...(query.entity ? { entity: query.entity } : {}),
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.from || query.to ? { createdAt } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.auditLog.count({ where }),
  ]);
  const actorIds = [...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : [])))];
  const people = new Map(
    (
      await prisma.user.findMany({
        where: { id: { in: actorIds }, role: { in: ['ADMIN', 'STAFF'] } },
        select: { id: true, name: true },
      })
    ).map((u) => [u.id, u.name]),
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      actorType: r.actorType,
      actorId: r.actorId,
      // Customers are not named here: the audit trail holds no personal data.
      actorName: r.actorId ? (people.get(r.actorId) ?? null) : null,
      action: r.action,
      entity: r.entity,
      entityId: r.entityId,
      before: r.before,
      after: r.after,
    })),
    total,
    page: query.page,
    pageSize: PAGE_SIZE,
  };
}
