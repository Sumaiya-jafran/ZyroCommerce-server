/**
 * Customers for staff (FR-15): list with order counts, details with order history and notes,
 * block and unblock. Contact details only with full customer access (A-11). Blocking writes a
 * block-list entry for the phone (and the email, when asked) so checkout refuses them (A-17).
 */
import type { Actor } from '../../domain/actor.js';
import { formatBdMobile, normaliseBdMobile } from '../../domain/phone.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';

export const CUSTOMER_PAGE_SIZE = 25;

const notFound = () => new AppError(404, 'NOT_FOUND', 'Customer not found');

/** Orders that count as sales: anything not cancelled or returned. */
const COUNTED: Prisma.OrderWhereInput = { status: { notIn: ['CANCELLED', 'RETURNED'] } };

export async function listCustomers(
  prisma: PrismaClient,
  query: { q?: string | undefined; blocked?: boolean | undefined; page: number },
  fullContact: boolean,
) {
  const where: Prisma.CustomerWhereInput = {};
  if (query.blocked !== undefined) where.blockedAt = query.blocked ? { not: null } : null;
  const q = query.q?.trim();
  if (q) {
    const or: Prisma.CustomerWhereInput[] = [{ name: { contains: q, mode: 'insensitive' } }];
    if (fullContact) {
      const phone = normaliseBdMobile(q);
      if (phone) or.push({ phone });
      if (q.includes('@')) or.push({ email: { equals: q.toLowerCase() } });
    }
    where.OR = or;
  }
  const [rows, total] = await Promise.all([
    prisma.customer.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      skip: (query.page - 1) * CUSTOMER_PAGE_SIZE,
      take: CUSTOMER_PAGE_SIZE,
      include: { _count: { select: { orders: true } } },
    }),
    prisma.customer.count({ where }),
  ]);
  const stats = await orderStats(
    prisma,
    rows.map((r) => r.id),
  );
  return {
    items: rows.map((c) => ({
      id: c.id,
      name: c.name,
      phone: fullContact ? formatBdMobile(c.phone) : null,
      email: fullContact ? c.email : null,
      orderCount: c._count.orders,
      totalSpent: stats.get(c.id)?.spent ?? 0,
      lastOrderAt: stats.get(c.id)?.last?.toISOString() ?? null,
      blocked: c.blockedAt !== null,
    })),
    total,
    page: query.page,
    pageSize: CUSTOMER_PAGE_SIZE,
  };
}

async function orderStats(prisma: PrismaClient, ids: string[]) {
  if (ids.length === 0) return new Map<string, { spent: number; last: Date | null }>();
  const grouped = await prisma.order.groupBy({
    by: ['customerId'],
    where: { customerId: { in: ids }, ...COUNTED },
    _sum: { total: true },
    _max: { placedAt: true },
  });
  return new Map(
    grouped.map((g) => [g.customerId, { spent: g._sum.total ?? 0, last: g._max.placedAt }]),
  );
}

export async function loadCustomer(prisma: PrismaClient, id: string, fullContact: boolean) {
  const customer = await prisma.customer.findUnique({
    where: { id },
    include: {
      orders: {
        orderBy: { placedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          orderNumber: true,
          placedAt: true,
          status: true,
          paymentStatus: true,
          total: true,
          channel: true,
        },
      },
      notes: { orderBy: { createdAt: 'desc' }, take: 100 },
    },
  });
  if (!customer) throw notFound();
  const authors = await prisma.user.findMany({
    where: { id: { in: [...new Set(customer.notes.map((n) => n.authorId))] } },
    select: { id: true, name: true },
  });
  const authorName = new Map(authors.map((a) => [a.id, a.name]));
  const stats = await orderStats(prisma, [customer.id]);
  return {
    id: customer.id,
    name: customer.name,
    phone: fullContact ? formatBdMobile(customer.phone) : null,
    email: fullContact ? customer.email : null,
    hasAccount: customer.userId !== null,
    createdAt: customer.createdAt.toISOString(),
    blocked: customer.blockedAt !== null,
    blockedAt: customer.blockedAt?.toISOString() ?? null,
    blockedReason: fullContact ? customer.blockedReason : null,
    orderCount: customer.orders.length,
    totalSpent: stats.get(customer.id)?.spent ?? 0,
    orders: customer.orders.map((o) => ({ ...o, placedAt: o.placedAt.toISOString() })),
    notes: customer.notes.map((n) => ({
      id: n.id,
      body: n.body,
      at: n.createdAt.toISOString(),
      by: authorName.get(n.authorId) ?? 'Staff',
    })),
  };
}

export async function addCustomerNote(
  prisma: PrismaClient,
  customerId: string,
  body: string,
  actor: Actor,
): Promise<void> {
  if (!actor.id) throw new AppError(403, 'FORBIDDEN', 'Only staff can add notes');
  const authorId = actor.id;
  const exists = await prisma.customer.count({ where: { id: customerId } });
  if (exists === 0) throw notFound();
  await prisma.customerNote.create({ data: { customerId, body: body.trim(), authorId } });
}

/** Blocks the customer's phone (and email when asked). Open orders are not changed. */
export async function blockCustomer(
  prisma: PrismaClient,
  customerId: string,
  input: { reason: string; includeEmail: boolean },
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<void> {
  if (!actor.id) throw new AppError(403, 'FORBIDDEN', 'Only staff can block customers');
  const staffId = actor.id;
  await prisma.$transaction(async (tx) => {
    const customer = await tx.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw notFound();
    if (customer.blockedAt) return; // already blocked: nothing to do
    const reason = input.reason.trim();
    await tx.customer.update({
      where: { id: customerId },
      data: { blockedAt: now, blockedReason: reason },
    });
    const entries: { type: 'PHONE' | 'EMAIL'; value: string }[] = [
      { type: 'PHONE', value: customer.phone },
    ];
    if (input.includeEmail && customer.email) {
      entries.push({ type: 'EMAIL', value: customer.email.toLowerCase() });
    }
    await tx.blockListEntry.createMany({
      data: entries.map((e) => ({ ...e, reason, createdById: staffId })),
    });
    await writeAudit(tx, {
      actor,
      action: 'customer.block',
      entity: 'Customer',
      entityId: customerId,
      before: { blocked: false },
      after: { blocked: true, email: entries.length > 1, note: reason },
      requestId: requestId ?? null,
    });
  });
}

export async function unblockCustomer(
  prisma: PrismaClient,
  customerId: string,
  actor: Actor,
  now: Date,
  requestId?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const customer = await tx.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw notFound();
    if (!customer.blockedAt) return;
    await tx.customer.update({
      where: { id: customerId },
      data: { blockedAt: null, blockedReason: null },
    });
    const values = [customer.phone, ...(customer.email ? [customer.email.toLowerCase()] : [])];
    await tx.blockListEntry.updateMany({
      where: { removedAt: null, value: { in: values } },
      data: { removedAt: now, removedById: actor.id },
    });
    await writeAudit(tx, {
      actor,
      action: 'customer.unblock',
      entity: 'Customer',
      entityId: customerId,
      before: { blocked: true },
      after: { blocked: false },
      requestId: requestId ?? null,
    });
  });
}
