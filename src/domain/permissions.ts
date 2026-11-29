/**
 * Permission catalogue for admin and staff (PRD permission matrix; decisions.md A-11, A-12, Q-21).
 * The API checks these on every route (build rule 6); the UI only mirrors them.
 */
import type { UserRole } from '../generated/prisma/enums.js';
import { Permission, StaffPreset } from '../generated/prisma/enums.js';

export { Permission, StaffPreset };

export const ALL_PERMISSIONS: readonly Permission[] = Object.values(Permission);

/**
 * Starting toggles for each predefined staff role, from the PRD matrix. The admin can switch any
 * permission on or off per account afterwards (A-12). Staff management, settings and refunds are
 * admin-only by default.
 */
export const PRESET_PERMISSIONS: Readonly<Record<StaffPreset, readonly Permission[]>> = {
  ORDER_STAFF: [
    'ORDERS_VIEW',
    'ORDERS_UPDATE',
    'ORDERS_CREATE_MANUAL',
    'CUSTOMERS_VIEW_FULL',
    'COURIERS_MANAGE',
    'REPORTS_LIMITED',
  ],
  INVENTORY_STAFF: [
    'PRODUCTS_MANAGE',
    'STOCK_MANAGE',
    'ORDERS_VIEW',
    'CUSTOMERS_VIEW_LIMITED',
    'REPORTS_LIMITED',
  ],
};

/** A broader permission includes its limited form (A-11). */
const IMPLIES: Partial<Record<Permission, readonly Permission[]>> = {
  CUSTOMERS_VIEW_FULL: ['CUSTOMERS_VIEW_LIMITED'],
  REPORTS_FULL: ['REPORTS_LIMITED'],
};

export interface PermissionSubject {
  role: UserRole;
  isActive: boolean;
  /** Rows from StaffPermission for this user. Ignored for ADMIN and CUSTOMER. */
  grants: readonly Permission[];
}

export function effectivePermissions(subject: PermissionSubject): ReadonlySet<Permission> {
  if (!subject.isActive) return new Set();
  if (subject.role === 'ADMIN') return new Set(ALL_PERMISSIONS);
  if (subject.role !== 'STAFF') return new Set();
  const result = new Set<Permission>();
  for (const grant of subject.grants) {
    result.add(grant);
    for (const implied of IMPLIES[grant] ?? []) result.add(implied);
  }
  return result;
}

export function hasPermission(subject: PermissionSubject, permission: Permission): boolean {
  return effectivePermissions(subject).has(permission);
}
