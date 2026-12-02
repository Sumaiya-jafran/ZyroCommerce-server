import type { MailMessage } from './mailer.js';

const SHOP_NAME = 'ZyroCommerce';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(
  heading: string,
  paragraphs: string[],
  action: { label: string; url: string },
): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`).join('');
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(heading)}</h1>${body}
<p style="margin:24px 0"><a href="${escapeHtml(action.url)}" style="background:#111;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">${escapeHtml(action.label)}</a></p>
<p style="font-size:13px;color:#555">If the button does not work, copy this link into your browser:<br>${escapeHtml(action.url)}</p>
</body></html>`;
}

export function passwordResetEmail(to: string, url: string, minutes: number): MailMessage {
  const intro = `Someone asked to reset the password for your ${SHOP_NAME} admin account. The link works once and expires in ${String(minutes)} minutes.`;
  const ignore = 'If this was not you, ignore this email. Your password stays the same.';
  return {
    to,
    subject: `Reset your ${SHOP_NAME} admin password`,
    text: `${intro}\n\n${url}\n\n${ignore}\n`,
    html: layout('Reset your password', [intro, ignore], { label: 'Choose a new password', url }),
  };
}

export function customerPasswordResetEmail(to: string, url: string, minutes: number): MailMessage {
  const intro = `Someone asked to reset the password for your ${SHOP_NAME} account. The link works once and expires in ${String(minutes)} minutes.`;
  const ignore = 'If this was not you, ignore this email. Your password stays the same.';
  return {
    to,
    subject: `Reset your ${SHOP_NAME} password`,
    text: `${intro}\n\n${url}\n\n${ignore}\n`,
    html: layout('Reset your password', [intro, ignore], { label: 'Choose a new password', url }),
  };
}

function taka(paisa: number): string {
  const amount = paisa / 100;
  return `Tk ${amount.toLocaleString('en-US', { minimumFractionDigits: paisa % 100 === 0 ? 0 : 2 })}`;
}

export interface ConfirmationOrder {
  orderNumber: string;
  customerName: string;
  subtotal: number;
  deliveryFee: number;
  discountTotal: number;
  couponCode: string | null;
  couponDiscount: number;
  total: number;
  items: {
    productName: string;
    size: string;
    colour: string;
    qty: number;
    lineTotal: number;
    printText?: string | null;
  }[];
}

/**
 * Order confirmation (A-14: sent only when the shopper gave an email). The tracking link carries
 * the order's secret in the URL fragment, which browsers never send to a server.
 */
export function orderConfirmationEmail(
  to: string,
  order: ConfirmationOrder,
  trackUrl: string,
): MailMessage {
  const lines = order.items.map(
    (item) =>
      `${String(item.qty)} x ${item.productName} (${item.size}, ${item.colour}${item.printText ? `, printed ${item.printText}` : ''}): ${taka(item.lineTotal)}`,
  );
  const offerSavings = order.discountTotal - order.couponDiscount;
  const totals = [
    `Items: ${taka(order.subtotal)}`,
    ...(offerSavings > 0 ? [`Offers: -${taka(offerSavings)}`] : []),
    ...(order.couponCode && order.couponDiscount > 0
      ? [`Code ${order.couponCode}: -${taka(order.couponDiscount)}`]
      : []),
    `Delivery: ${taka(order.deliveryFee)}`,
    `Total to pay on delivery: ${taka(order.total)}`,
  ];
  const intro = `Thank you, ${order.customerName}. We have received your order ${order.orderNumber}. You pay in cash when it is delivered. We will call or message you before it ships.`;
  return {
    to,
    subject: `Your ${SHOP_NAME} order ${order.orderNumber}`,
    text: `${intro}\n\n${lines.join('\n')}\n\n${totals.join('\n')}\n\nTrack your order: ${trackUrl}\n`,
    html: layout(`Order ${order.orderNumber} received`, [intro, ...lines, ...totals], {
      label: 'Track your order',
      url: trackUrl,
    }),
  };
}

/** A new staff account: the link sets the first password (same page as a password reset). */
export function staffInviteEmail(to: string, url: string, hours: number): MailMessage {
  const intro = `An account has been made for you in the ${SHOP_NAME} admin. Choose a password to start. The link works once and expires in ${String(hours)} hours.`;
  const ignore = 'If you were not expecting this, ignore this email.';
  return {
    to,
    subject: `Your ${SHOP_NAME} admin account`,
    text: `${intro}\n\n${url}\n\n${ignore}\n`,
    html: layout('Welcome to the admin', [intro, ignore], { label: 'Choose a password', url }),
  };
}

/** New storefront order, for the shop. Customer details stay in the admin (privacy NFR). */
export function newOrderAlertEmail(
  to: string,
  order: { orderNumber: string; total: number; district: string; itemCount: number; url: string },
): MailMessage {
  const line = `Order ${order.orderNumber}: ${String(order.itemCount)} item${order.itemCount === 1 ? '' : 's'}, ${taka(order.total)} cash on delivery, to ${order.district}.`;
  return {
    to,
    subject: `New order ${order.orderNumber} (${taka(order.total)})`,
    text: `${line}

${order.url}
`,
    html: layout('New order', [line], { label: 'Open the order', url: order.url }),
  };
}
