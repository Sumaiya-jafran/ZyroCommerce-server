import { csvRow } from '../../lib/csv.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { formatBdMobile } from '../../domain/phone.js';

/** Most orders in one CSV download or bulk action (A-108). */
export const BULK_MAX = 100;

const taka = (paisa: number) => (paisa / 100).toFixed(2);

const dhaka = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** "2026-12-02 06:42" in Bangladesh time. */
function dhakaTime(date: Date): string {
  const parts = Object.fromEntries(dhaka.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = parts.hour === '24' ? '00' : (parts.hour ?? '00');
  return `${parts.year ?? ''}-${parts.month ?? ''}-${parts.day ?? ''} ${hour}:${parts.minute ?? ''}`;
}

/**
 * The chosen orders as CSV (R2-6, FR-R2-24): one row per order, in the order given, money in taka,
 * times in Bangladesh time. Phone, email and street address are left empty for staff without full
 * customer access (A-63). Cells are protected against spreadsheet formulas (A-60) and the file
 * starts with a byte-order mark so Excel shows Bangla names.
 */
export async function ordersCsv(
  prisma: PrismaClient,
  orderIds: readonly string[],
  fullContact: boolean,
): Promise<{ csv: string; count: number }> {
  const rows = await prisma.order.findMany({
    where: { id: { in: [...orderIds] } },
    include: {
      items: { orderBy: { id: 'asc' } },
      shipments: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });
  const byId = new Map(rows.map((o) => [o.id, o]));
  const header = csvRow([
    'Order',
    'Placed (Dhaka time)',
    'Status',
    'Payment',
    'Channel',
    'Customer',
    'Phone',
    'Email',
    'Address',
    'Upazila',
    'District',
    'Division',
    'Delivery note',
    'Items',
    'Item count',
    'Subtotal (Tk)',
    'Discount (Tk)',
    'Coupon',
    'Delivery fee (Tk)',
    'Total (Tk)',
    'Courier',
    'Tracking',
  ]);
  const lines = [header];
  for (const id of orderIds) {
    const o = byId.get(id);
    if (!o) continue;
    const items = o.items
      .map((i) => {
        const print = i.printText ? ` [${i.printText}]` : '';
        return `${i.productName} (${i.size}, ${i.colour}) x${String(i.qty)}${print}`;
      })
      .join('; ');
    const shipment = o.shipments[0];
    lines.push(
      csvRow([
        o.orderNumber,
        dhakaTime(o.placedAt),
        o.status,
        o.paymentStatus,
        o.channel,
        o.customerName,
        fullContact ? formatBdMobile(o.customerPhone) : '',
        fullContact ? o.customerEmail : '',
        fullContact ? o.addressLine : '',
        fullContact ? o.upazila : '',
        o.district,
        o.division,
        fullContact ? o.deliveryInstructions : '',
        items,
        o.items.reduce((n, i) => n + i.qty, 0),
        taka(o.subtotal),
        taka(o.discountTotal),
        o.couponCode,
        taka(o.deliveryFee),
        taka(o.total),
        shipment ? (shipment.carrierName ?? shipment.courier) : '',
        shipment ? (shipment.trackingCode ?? shipment.consignmentId) : '',
      ]),
    );
  }
  return { csv: `\uFEFF${lines.join('\r\n')}\r\n`, count: lines.length - 1 };
}
