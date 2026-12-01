import { beforeEach, describe, expect, it } from 'vitest';

import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { checkoutBody, createJersey, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

interface CartLine {
  lineId: string;
  variantId: string;
  qty: number;
  print: { name: string | null; number: number | null } | null;
  printUnitPrice: number;
  printFee: number;
  lineTotal: number;
  issue: string | null;
}
interface Cart {
  lines: CartLine[];
  subtotal: number;
  total: number | null;
  canCheckout: boolean;
}

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;
const PRINT_PRICE = 30_000;

/** A published jersey with printing switched on (৳300, up to 12 letters, 0 to 99). */
async function printableJersey(stockQty = 10) {
  const variant = await createJersey({ stockQty });
  await prisma.product.update({
    where: { id: variant.productId },
    data: { printEnabled: true, printPrice: PRINT_PRICE },
  });
  return variant;
}

const add = (b: Browser, variantId: string, qty: number, print?: unknown) =>
  b.post('/cart/items', { variantId, qty, ...(print === undefined ? {} : { print }) });

async function owner(t: AuthTestApp) {
  const user = await createStaff({ role: 'ADMIN' });
  return signInStaff(t.app, user.email ?? '');
}

describe('product page', () => {
  it('shows the printing price and limits only when printing is on', async () => {
    const t = buildAuthApp();
    const plain = await createJersey();
    const printable = await printableJersey();
    const slugOf = async (productId: string) =>
      (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).slug;
    const b = await browser(t.app);
    const off = (await b.get(`/catalog/products/${await slugOf(plain.productId)}`).expect(200))
      .body as { printing: unknown };
    expect(off.printing).toBeNull();
    const on = (await b.get(`/catalog/products/${await slugOf(printable.productId)}`).expect(200))
      .body as { printing: unknown };
    expect(on.printing).toEqual({ price: PRINT_PRICE, nameMaxLength: 12, numberMax: 99 });
  });
});

describe('cart with printing', () => {
  it('keeps each print on its own line, priced on the server', async () => {
    const t = buildAuthApp();
    const variant = await printableJersey();
    const b = await browser(t.app);
    await add(b, variant.id, 1).expect(200);
    await add(b, variant.id, 1, { name: 'messi', number: 10 }).expect(200);
    const cart = (await add(b, variant.id, 1, { name: ' MESSI ', number: 10 }).expect(200))
      .body as Cart;
    expect(cart.lines.map((l) => [l.qty, l.print, l.printFee, l.lineTotal])).toEqual([
      [1, null, 0, 150_000],
      [2, { name: 'MESSI', number: 10 }, 60_000, 360_000],
    ]);
    expect(cart.subtotal).toBe(510_000);

    // Changing and removing one line leaves the other alone.
    const printed = cart.lines.find((l) => l.print !== null);
    if (!printed) throw new Error('printed line missing');
    const changed = (await b.put(`/cart/lines/${printed.lineId}`, { qty: 1 }).expect(200))
      .body as Cart;
    expect(changed.lines.map((l) => l.qty)).toEqual([1, 1]);
    const removed = (await b.del(`/cart/lines/${printed.lineId}`).expect(200)).body as Cart;
    expect(removed.lines).toHaveLength(1);
    expect(removed.lines[0]?.print).toBeNull();
  });

  it('refuses prints the product does not offer or that break its limits', async () => {
    const t = buildAuthApp();
    const plain = await createJersey();
    const variant = await printableJersey();
    const b = await browser(t.app);
    expect(errorCode((await add(b, plain.id, 1, { number: 7 }).expect(422)).body)).toBe(
      'PRINT_NOT_OFFERED',
    );
    expect(
      errorCode((await add(b, variant.id, 1, { name: 'ABCDEFGHIJKLM' }).expect(422)).body),
    ).toBe('PRINT_NAME_TOO_LONG');
    expect(errorCode((await add(b, variant.id, 1, { name: 'R9' }).expect(422)).body)).toBe(
      'INVALID_PRINT_NAME',
    );
    await add(b, variant.id, 1, { number: 100 }).expect(400);
  });

  it('shares one size’s stock between its printed and plain lines', async () => {
    const t = buildAuthApp();
    const variant = await printableJersey(3);
    const b = await browser(t.app);
    await add(b, variant.id, 2).expect(200);
    expect(errorCode((await add(b, variant.id, 2, { number: 9 }).expect(422)).body)).toBe(
      'NOT_ENOUGH_STOCK',
    );
    await add(b, variant.id, 1, { number: 9 }).expect(200);
  });

  it('flags a printed line when staff switch printing off, and blocks checkout', async () => {
    const t = buildAuthApp();
    const variant = await printableJersey();
    const b = await browser(t.app);
    await add(b, variant.id, 1, { number: 9 }).expect(200);
    await prisma.product.update({
      where: { id: variant.productId },
      data: { printEnabled: false },
    });
    const cart = (await b.get('/cart').expect(200)).body as Cart;
    expect(cart.lines[0]?.issue).toBe('PRINT_UNAVAILABLE');
    expect(cart.canCheckout).toBe(false);
    await b.post('/checkout', checkoutBody({ expectedTotal: 188_000 })).expect(422);
  });
});

describe('orders with printing', () => {
  async function placePrintedOrder(t: AuthTestApp) {
    const variant = await printableJersey(5);
    const b = await browser(t.app);
    await add(b, variant.id, 2, { name: 'Messi', number: 10 }).expect(200);
    await add(b, variant.id, 1).expect(200);
    // 3 x ৳1,500 + 2 x ৳300 printing + ৳80 delivery.
    const res = await b.post('/checkout', checkoutBody({ expectedTotal: 518_000 })).expect(201);
    const { orderNumber } = res.body as { orderNumber: string };
    const order = await prisma.order.findUniqueOrThrow({
      where: { orderNumber },
      include: { items: { orderBy: { printFee: 'asc' } } },
    });
    return { variant, order };
  }

  it('copies the print and its price into the order and reserves the size once', async () => {
    const t = buildAuthApp();
    const { variant, order } = await placePrintedOrder(t);
    expect(order).toMatchObject({ subtotal: 510_000, total: 518_000 });
    expect(
      order.items.map((i) => [i.qty, i.printText, i.printName, i.printNumber, i.printFee]),
    ).toEqual([
      [1, null, null, null, 0],
      [2, 'MESSI 10', 'MESSI', 10, 60_000],
    ]);
    const reservations = await prisma.stockReservation.findMany({ where: { orderId: order.id } });
    expect(reservations.map((r) => r.qty)).toEqual([3]);
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(2);

    const staff = await owner(t);
    const detail = (await staff.get(`/admin/orders/${order.id}`).expect(200)).body as {
      hasPrintedItems: boolean;
      items: { printText: string | null; printFee: number }[];
    };
    expect(detail.hasPrintedItems).toBe(true);
    expect(detail.items.some((i) => i.printText === 'MESSI 10' && i.printFee === 60_000)).toBe(
      true,
    );
  });

  it('takes back printed jerseys only when they are faulty', async () => {
    const t = buildAuthApp();
    const { order } = await placePrintedOrder(t);
    const staff = await owner(t);
    for (const to of ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED']) {
      await staff.post(`/admin/orders/${order.id}/status`, { to }).expect(200);
    }
    const status = (extra: Record<string, unknown>) =>
      staff.post(`/admin/orders/${order.id}/status`, { to: 'RETURNED', ...extra });
    expect(errorCode((await status({}).expect(409)).body)).toBe('PRINTED_NOT_RETURNABLE');
    expect(errorCode((await status({ faulty: true }).expect(422)).body)).toBe(
      'FAULTY_NOTE_REQUIRED',
    );
    await status({ faulty: true, note: 'Number peeling off' }).expect(200);
    const event = await prisma.orderStatusEvent.findFirstOrThrow({
      where: { orderId: order.id, toStatus: 'RETURNED' },
    });
    expect(event.note).toBe('Faulty printed items: Number peeling off');
  });

  it('lets staff add a printed jersey to a manual order', async () => {
    const t = buildAuthApp();
    const variant = await printableJersey();
    const staff = await owner(t);
    const upazila = await prisma.upazila.findFirstOrThrow({
      where: { district: { name: 'Dhaka' } },
    });
    const quote = (
      await staff
        .post('/admin/orders/manual/quote', {
          upazilaId: upazila.id,
          items: [{ variantId: variant.id, qty: 1, print: { name: 'Kane', number: 9 } }],
        })
        .expect(200)
    ).body as { subtotal: number };
    expect(quote.subtotal).toBe(180_000);
  });
});

describe('admin printing settings', () => {
  it('saves printing settings, checks their limits and audits changes', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const staff = await owner(t);
    const path = `/admin/catalog/products/${variant.productId}`;
    const saved = (
      await staff
        .patch(path, {
          printEnabled: true,
          printPrice: 25_000,
          printNameMax: 10,
          printNumberMax: 23,
        })
        .expect(200)
    ).body as Record<string, unknown>;
    expect(saved).toMatchObject({
      printEnabled: true,
      printPrice: 25_000,
      printNameMax: 10,
      printNumberMax: 23,
    });
    await staff.patch(path, { printNameMax: 21 }).expect(400);
    await staff.patch(path, { printNumberMax: 100 }).expect(400);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'product.print.update', entityId: variant.productId },
    });
    expect(audit.after).toMatchObject({ printEnabled: true, printPrice: 25_000 });
  });
});
