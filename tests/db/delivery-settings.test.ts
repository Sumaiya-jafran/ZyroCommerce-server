import { beforeEach, describe, expect, it } from 'vitest';

import type { ErrorBody } from '../../src/middleware/error-handler.js';
import { seedDeliveryDefaults } from '../../src/modules/seed/defaults.js';
import { DHAKA_DISTRICT_ID, seedLocations } from '../../src/modules/seed/locations.js';
import { browser, buildAuthApp, createStaff, signInStaff } from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

const code = (res: { body: unknown }) => (res.body as ErrorBody).error.code;
const CHATTOGRAM_DISTRICT_ID = 8;

beforeEach(async () => {
  await resetDatabase();
  await seedLocations(prisma);
  await seedDeliveryDefaults(prisma);
});

describe('delivery settings', () => {
  it('shows the starting fees publicly', async () => {
    const t = buildAuthApp();
    const res = await (await browser(t.app)).get('/shop/info').expect(200);
    expect(res.body).toMatchObject({
      freeDeliveryThreshold: null,
      whatsappNumber: null,
      rules: [
        { districtId: null, fee: 13_000, minOrderValue: 0 },
        { districtId: DHAKA_DISTRICT_ID, districtName: 'Dhaka', fee: 8_000, minOrderValue: 0 },
      ],
    });
  });

  it('lets the admin replace the fee table and audits old and new values', async () => {
    const t = buildAuthApp();
    const admin = await createStaff({ role: 'ADMIN' });
    const b = await signInStaff(t.app, admin.email ?? '');
    const res = await b.agent
      .put('/admin/settings/delivery')
      .set('x-csrf-token', b.csrfToken)
      .send({
        rules: [
          { districtId: null, minOrderValue: 0, fee: 12_000 },
          { districtId: DHAKA_DISTRICT_ID, minOrderValue: 0, fee: 7_000 },
          { districtId: CHATTOGRAM_DISTRICT_ID, minOrderValue: 0, fee: 10_000 },
        ],
        freeDeliveryThreshold: 300_000,
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ freeDeliveryThreshold: 300_000 });
    expect((res.body as { rules: unknown[] }).rules).toHaveLength(3);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.delivery.update' },
    });
    expect(audit.actorId).toBe(admin.id);
    expect(audit.before).toMatchObject({ freeDeliveryThreshold: null });
    expect(audit.after).toMatchObject({ freeDeliveryThreshold: 300_000 });
  });

  it('requires a default rule, unique rules and real districts', async () => {
    const t = buildAuthApp();
    const admin = await createStaff({ role: 'ADMIN' });
    const b = await signInStaff(t.app, admin.email ?? '');
    const put = (body: object) =>
      b.agent.put('/admin/settings/delivery').set('x-csrf-token', b.csrfToken).send(body);

    expect(
      code(
        await put({
          rules: [{ districtId: DHAKA_DISTRICT_ID, minOrderValue: 0, fee: 1 }],
          freeDeliveryThreshold: null,
        }),
      ),
    ).toBe('DEFAULT_DELIVERY_RULE_REQUIRED');
    expect(
      code(
        await put({
          rules: [
            { districtId: null, minOrderValue: 0, fee: 1 },
            { districtId: null, minOrderValue: 0, fee: 2 },
          ],
          freeDeliveryThreshold: null,
        }),
      ),
    ).toBe('DUPLICATE_DELIVERY_RULE');
    expect(
      code(
        await put({
          rules: [
            { districtId: null, minOrderValue: 0, fee: 1 },
            { districtId: 9999, minOrderValue: 0, fee: 2 },
          ],
          freeDeliveryThreshold: null,
        }),
      ),
    ).toBe('UNKNOWN_DISTRICT');
    expect(
      code(
        await put({
          rules: [{ districtId: null, minOrderValue: 0, fee: -5 }],
          freeDeliveryThreshold: null,
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(await prisma.deliveryRule.count()).toBe(2);
  });

  it('refuses staff without the settings permission', async () => {
    const t = buildAuthApp();
    const staff = await createStaff({ preset: 'ORDER_STAFF' });
    const b = await signInStaff(t.app, staff.email ?? '');
    expect(code(await b.get('/admin/settings/delivery'))).toBe('FORBIDDEN');
    const res = await b.agent
      .put('/admin/settings/delivery')
      .set('x-csrf-token', b.csrfToken)
      .send({
        rules: [{ districtId: null, minOrderValue: 0, fee: 1 }],
        freeDeliveryThreshold: null,
      });
    expect(code(res)).toBe('FORBIDDEN');
  });
});
