import { beforeEach, describe, expect, it } from 'vitest';

import { publicAuthorName } from '../../src/modules/reviews/service.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInCustomer,
  signInStaff,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { createJersey, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

let orders = 0;

/** An account order with one line of this size, in the given status. */
async function orderFor(
  email: string,
  variant: { id: string },
  status: 'DELIVERED' | 'SHIPPED' = 'DELIVERED',
  customerName = 'Rahim Uddin',
) {
  orders += 1;
  const user = await prisma.user.findFirstOrThrow({ where: { email } });
  const customer =
    (await prisma.customer.findUnique({ where: { userId: user.id } })) ??
    (await prisma.customer.create({
      data: { phone: `+88017${String(20000000 + orders)}`, name: customerName, userId: user.id },
    }));
  return prisma.order.create({
    data: {
      orderNumber: `ZC-REV${String(orders).padStart(4, '0')}`,
      lookupTokenHash: `review-hash-${String(orders)}`,
      userId: user.id,
      customerId: customer.id,
      customerName,
      customerPhone: customer.phone,
      division: 'Dhaka',
      district: 'Dhaka',
      upazila: 'Dhanmondi',
      addressLine: 'House 1, Road 2',
      status,
      deliveredAt: status === 'DELIVERED' ? new Date() : null,
      subtotal: 150_000,
      deliveryFee: 6000,
      total: 156_000,
      items: {
        create: {
          variantId: variant.id,
          productName: 'Test jersey',
          productSlug: 'test',
          sku: 'SKU',
          size: 'M',
          colour: 'Blue',
          originalUnitPrice: 150_000,
          unitPrice: 150_000,
          qty: 1,
          lineTotal: 150_000,
        },
      },
    },
  });
}

const write = (b: Browser, productId: string, body: object) =>
  b.put(`/account/reviews/${productId}`, body);

async function moderator(t: AuthTestApp) {
  const staff = await createStaff({ permissions: ['REVIEWS_MANAGE'] });
  return signInStaff(t.app, staff.email ?? '');
}

describe('publicAuthorName', () => {
  it('shows a first name and last initial only', () => {
    expect(publicAuthorName('Rahim Uddin')).toBe('Rahim U.');
    expect(publicAuthorName('  md. karim  hasan ')).toBe('md. H.');
    expect(publicAuthorName('Nusrat')).toBe('Nusrat');
    expect(publicAuthorName('আরিফ হোসেন')).toBe('আরিফ হো.');
    expect(publicAuthorName('123 !!')).toBe('Customer');
  });
});

describe('writing a review', () => {
  it('needs a signed-in customer with a delivered order of the product', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const guest = await browser(t.app);
    await guest.get(`/account/reviews/${jersey.productId}`).expect(401);

    const b = await signInCustomer(t);
    const before = await b.get(`/account/reviews/${jersey.productId}`).expect(200);
    expect(before.body).toEqual({ canReview: false, review: null });
    const blocked = await write(b, jersey.productId, { rating: 5, body: 'Great shirt, fits well' });
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ error: { code: 'REVIEW_NOT_ALLOWED' } });

    // A shipped order is not enough.
    await orderFor('shopper@example.test', jersey, 'SHIPPED');
    await write(b, jersey.productId, { rating: 5, body: 'Great shirt, fits well' }).expect(403);

    await orderFor('shopper@example.test', jersey, 'DELIVERED', 'Rahim Uddin');
    const saved = await write(b, jersey.productId, {
      rating: 5,
      body: '  Great shirt, fits well  ',
    }).expect(200);
    expect(saved.body).toMatchObject({
      canReview: true,
      review: {
        rating: 5,
        body: 'Great shirt, fits well',
        authorName: 'Rahim U.',
        status: 'PENDING',
      },
    });
  });

  it('checks the rating and length', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await signInCustomer(t);
    await orderFor('shopper@example.test', jersey);
    await write(b, jersey.productId, { rating: 6, body: 'Great shirt, fits well' }).expect(400);
    await write(b, jersey.productId, { rating: 0, body: 'Great shirt, fits well' }).expect(400);
    await write(b, jersey.productId, { rating: 4, body: 'short' }).expect(400);
    await write(b, jersey.productId, { rating: 4, body: 'x'.repeat(1001) }).expect(400);
  });

  it('keeps one review per customer and product; a rewrite waits for approval again', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const b = await signInCustomer(t);
    await orderFor('shopper@example.test', jersey);
    await write(b, jersey.productId, { rating: 5, body: 'Great shirt, fits well' }).expect(200);
    const review = await prisma.review.findFirstOrThrow();
    await prisma.review.update({
      where: { id: review.id },
      data: { status: 'APPROVED', featured: true },
    });
    await write(b, jersey.productId, { rating: 3, body: 'Colour faded after a wash' }).expect(200);
    expect(await prisma.review.count()).toBe(1);
    expect(await prisma.review.findFirstOrThrow()).toMatchObject({
      rating: 3,
      status: 'PENDING',
      featured: false,
    });
    const gone = await b.del(`/account/reviews/${jersey.productId}`).expect(200);
    expect(gone.body).toEqual({ canReview: true, review: null });
  });
});

describe('moderation and public reviews', () => {
  it('shows only approved reviews, with the average, and features them on the homepage', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    const product = await prisma.product.findUniqueOrThrow({ where: { id: jersey.productId } });
    const one = await signInCustomer(t, 'one@example.test');
    const two = await signInCustomer(t, 'two@example.test');
    await orderFor('one@example.test', jersey, 'DELIVERED', 'Ayesha Khan');
    await orderFor('two@example.test', jersey, 'DELIVERED', 'Tanvir Ahmed');
    await write(one, jersey.productId, { rating: 5, body: 'Perfect fit and fast delivery' });
    await write(two, jersey.productId, { rating: 2, body: 'Stitching came loose quickly' });

    const guest = await browser(t.app);
    let page = await guest.get(`/reviews/products/${product.slug}`).expect(200);
    expect(page.body).toMatchObject({ summary: { average: null, count: 0 }, items: [] });

    const staff = await moderator(t);
    const queue = await staff.get('/admin/reviews?status=PENDING').expect(200);
    expect(queue.body).toMatchObject({ total: 2, counts: { PENDING: 2, APPROVED: 0 } });
    const [first, second] = (queue.body as { items: { id: string; authorName: string }[] }).items;
    expect(first?.authorName).toBe('Ayesha K.');

    // Featuring needs approval first.
    await staff.patch(`/admin/reviews/${first?.id ?? ''}`, { featured: true }).expect(422);
    const approved = await staff
      .patch(`/admin/reviews/${first?.id ?? ''}`, { status: 'APPROVED', featured: true })
      .expect(200);
    expect(approved.body).toMatchObject({ status: 'APPROVED', featured: true });
    await staff.patch(`/admin/reviews/${second?.id ?? ''}`, { status: 'APPROVED' }).expect(200);

    page = await guest.get(`/reviews/products/${product.slug}`).expect(200);
    expect(page.body).toMatchObject({
      summary: { average: 3.5, count: 2, stars: [0, 1, 0, 0, 1] },
      total: 2,
    });
    expect(JSON.stringify(page.body)).not.toContain('@example.test');

    const featured = await guest.get('/reviews/featured').expect(200);
    expect(featured.body).toMatchObject({
      items: [{ authorName: 'Ayesha K.', rating: 5, product: { slug: product.slug } }],
    });

    // Rejecting takes it off the page and the homepage, and is audit-logged.
    await staff
      .patch(`/admin/reviews/${first?.id ?? ''}`, { status: 'REJECTED', staffNote: 'Spam' })
      .expect(200);
    expect((await guest.get('/reviews/featured').expect(200)).body).toEqual({ items: [] });
    page = await guest.get(`/reviews/products/${product.slug}`).expect(200);
    expect(page.body).toMatchObject({ summary: { average: 2, count: 1 } });
    const audit = await prisma.auditLog.findMany({ where: { entity: 'Review' } });
    expect(audit.map((a) => a.action)).toContain('review.status.change');

    // Archived products drop off the homepage.
    await staff.patch(`/admin/reviews/${first?.id ?? ''}`, { status: 'APPROVED', featured: true });
    await prisma.product.update({ where: { id: product.id }, data: { status: 'ARCHIVED' } });
    expect((await guest.get('/reviews/featured').expect(200)).body).toEqual({ items: [] });
  });

  it('needs the Moderate reviews permission', async () => {
    const t = buildAuthApp();
    const other = await createStaff({ preset: 'ORDER_STAFF' });
    const staff = await signInStaff(t.app, other.email ?? '');
    await staff.get('/admin/reviews').expect(403);
    const customer = await signInCustomer(t);
    await customer.get('/admin/reviews').expect(401);
  });

  it('the database refuses a featured review that is not approved, and stars outside 1 to 5', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    await signInCustomer(t);
    const user = await prisma.user.findFirstOrThrow({ where: { email: 'shopper@example.test' } });
    const base = { productId: jersey.productId, userId: user.id, body: 'Nice', authorName: 'A' };
    await expect(prisma.review.create({ data: { ...base, rating: 6 } })).rejects.toThrow();
    await expect(
      prisma.review.create({ data: { ...base, rating: 5, featured: true } }),
    ).rejects.toThrow();
  });
});
