/**
 * Bangladeshi mobile numbers. Shoppers type them many ways ("01712-345678", "+880 1712 345678",
 * "8801712345678"); orders, customers and the block list all store one form, +8801XXXXXXXXX,
 * so the same phone always matches.
 *
 * A Bangladeshi mobile number is 11 digits starting 01, and the third digit is the operator
 * code (3 to 9). Landlines are not accepted: couriers call or text the mobile number.
 */
const BD_MOBILE = /^(?:\+?880|0)?(1[3-9]\d{8})$/;

export function normaliseBdMobile(input: string): string | null {
  const compact = input.replace(/[\s\-().]/g, '');
  const match = BD_MOBILE.exec(compact);
  if (!match?.[1]) return null;
  // "0" + 10 digits or "880" + 10 digits; a bare 10-digit "17..." is also accepted.
  return `+880${match[1]}`;
}

/** 01712-345678 style, for showing a stored number to the shopper who typed it. */
export function formatBdMobile(normalised: string): string {
  const local = `0${normalised.slice(4)}`;
  return `${local.slice(0, 5)}-${local.slice(5)}`;
}
