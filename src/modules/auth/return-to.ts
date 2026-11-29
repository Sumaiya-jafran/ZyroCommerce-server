/**
 * Where to send the shopper after sign-in. Only a path on the storefront is accepted, so a link
 * cannot redirect to another site (open redirect).
 */
export function safeReturnTo(value: string | undefined, fallback = '/account'): string {
  if (value === undefined) return fallback;
  if (value.length > 512 || !value.startsWith('/') || value.startsWith('//')) return fallback;
  if (value.includes('\\') || hasControlCharacter(value)) return fallback;
  try {
    const parsed = new URL(value, 'https://storefront.invalid');
    if (parsed.origin !== 'https://storefront.invalid') return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
