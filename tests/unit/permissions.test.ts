import { describe, expect, it } from 'vitest';

import {
  ALL_PERMISSIONS,
  effectivePermissions,
  hasPermission,
  PRESET_PERMISSIONS,
  type Permission,
} from '../../src/domain/permissions.js';

/**
 * The PRD permission matrix, written out row by row ("Limited" = the *_LIMITED permission, A-11).
 * Refunds have no PRD row; they are admin-only by default (Q-21).
 */
const PRD_MATRIX: Record<string, { order: Permission | null; inventory: Permission | null }> = {
  'Manage products': { order: null, inventory: 'PRODUCTS_MANAGE' },
  'Manage stock': { order: null, inventory: 'STOCK_MANAGE' },
  'View orders': { order: 'ORDERS_VIEW', inventory: 'ORDERS_VIEW' },
  'Update orders': { order: 'ORDERS_UPDATE', inventory: null },
  'Create manual orders': { order: 'ORDERS_CREATE_MANUAL', inventory: null },
  'View customer details': { order: 'CUSTOMERS_VIEW_FULL', inventory: 'CUSTOMERS_VIEW_LIMITED' },
  'Manage couriers': { order: 'COURIERS_MANAGE', inventory: null },
  Reports: { order: 'REPORTS_LIMITED', inventory: 'REPORTS_LIMITED' },
  'Manage staff': { order: null, inventory: null },
  'Settings and payment configuration': { order: null, inventory: null },
};

function staff(grants: readonly Permission[], isActive = true) {
  return { role: 'STAFF' as const, isActive, grants };
}

describe('permission presets match the PRD matrix', () => {
  it.each(Object.entries(PRD_MATRIX))('%s', (_row, expected) => {
    const order = new Set(PRESET_PERMISSIONS.ORDER_STAFF);
    const inventory = new Set(PRESET_PERMISSIONS.INVENTORY_STAFF);
    if (expected.order) expect(order.has(expected.order)).toBe(true);
    if (expected.inventory) expect(inventory.has(expected.inventory)).toBe(true);
  });

  it('grants nothing beyond the matrix', () => {
    const allowedOrder = Object.values(PRD_MATRIX).flatMap((r) => (r.order ? [r.order] : []));
    const allowedInventory = Object.values(PRD_MATRIX).flatMap((r) =>
      r.inventory ? [r.inventory] : [],
    );
    expect([...PRESET_PERMISSIONS.ORDER_STAFF].sort()).toEqual([...new Set(allowedOrder)].sort());
    expect([...PRESET_PERMISSIONS.INVENTORY_STAFF].sort()).toEqual(
      [...new Set(allowedInventory)].sort(),
    );
  });

  it('keeps staff, settings and refunds out of every preset', () => {
    for (const preset of Object.values(PRESET_PERMISSIONS)) {
      expect(preset).not.toContain('STAFF_MANAGE');
      expect(preset).not.toContain('SETTINGS_MANAGE');
      expect(preset).not.toContain('REFUNDS_MANAGE');
    }
  });
});

describe('effectivePermissions', () => {
  it('gives the admin every permission', () => {
    expect([...effectivePermissions({ role: 'ADMIN', isActive: true, grants: [] })].sort()).toEqual(
      [...ALL_PERMISSIONS].sort(),
    );
  });

  it('gives customers no admin permissions, whatever rows exist', () => {
    expect(
      effectivePermissions({ role: 'CUSTOMER', isActive: true, grants: ['STAFF_MANAGE'] }).size,
    ).toBe(0);
  });

  it('gives deactivated accounts nothing, including admins', () => {
    expect(effectivePermissions({ role: 'ADMIN', isActive: false, grants: [] }).size).toBe(0);
    expect(effectivePermissions(staff(['ORDERS_VIEW'], false)).size).toBe(0);
  });

  it('uses exactly the toggles granted to staff', () => {
    const subject = staff(['ORDERS_VIEW', 'STOCK_MANAGE']);
    expect(hasPermission(subject, 'ORDERS_VIEW')).toBe(true);
    expect(hasPermission(subject, 'STOCK_MANAGE')).toBe(true);
    expect(hasPermission(subject, 'ORDERS_UPDATE')).toBe(false);
  });

  it('lets full access imply the limited form, not the reverse', () => {
    expect(hasPermission(staff(['CUSTOMERS_VIEW_FULL']), 'CUSTOMERS_VIEW_LIMITED')).toBe(true);
    expect(hasPermission(staff(['REPORTS_FULL']), 'REPORTS_LIMITED')).toBe(true);
    expect(hasPermission(staff(['CUSTOMERS_VIEW_LIMITED']), 'CUSTOMERS_VIEW_FULL')).toBe(false);
    expect(hasPermission(staff(['REPORTS_LIMITED']), 'REPORTS_FULL')).toBe(false);
  });
});
