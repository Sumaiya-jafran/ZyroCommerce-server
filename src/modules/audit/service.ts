import type { Actor } from '../../domain/actor.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../lib/prisma.js';
import { redact } from '../../lib/redact.js';

/**
 * Dotted action names, e.g. "variant.stock.adjust", "order.status.change", "product.price.update",
 * "staff.permission.grant". Kept as a string so new modules can add actions without a migration.
 */
export type AuditAction = `${string}.${string}`;

export interface AuditEntry {
  actor: Actor;
  action: AuditAction;
  entity: string;
  entityId: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  requestId?: string | null;
}

function toJson(value: Record<string, unknown> | null | undefined) {
  if (value === null || value === undefined) return undefined;
  // Personal data never enters the audit trail; the entity id identifies the record.
  return redact(value) as Prisma.InputJsonValue;
}

/**
 * Writes one append-only audit entry (build rule 7). Call it inside the same transaction as the
 * change it records, so the change and its audit entry commit or roll back together.
 */
export async function writeAudit(tx: Tx, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorType: entry.actor.type,
      actorId: entry.actor.id,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      before: toJson(entry.before),
      after: toJson(entry.after),
      requestId: entry.requestId ?? null,
    },
  });
}
