/**
 * Removes personal data and secrets before anything is logged (build rule 8, PRD privacy NFR).
 * Two layers: keys that name sensitive fields are replaced whole, and free-text strings are
 * scrubbed of anything shaped like an email address or a Bangladeshi phone number.
 */

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 8;

/** Substrings that mark a key as sensitive, matched against the key in lower case with separators removed. */
const SENSITIVE_KEY_PARTS = [
  'phone',
  'mobile',
  'email',
  'address',
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'otp',
  'apikey',
  'cardnumber',
  'cvv',
  'signature',
] as const;

/** Whole keys that are sensitive but too short or generic to match as substrings. */
const SENSITIVE_KEYS = new Set([
  'line',
  'line1',
  'line2',
  'upazila',
  'thana',
  'district',
  'division',
  'customername',
  'recipientname',
  'fullname',
  'deliveryinstructions',
  'ip',
  'ipaddress',
  'remoteaddress',
]);

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Bangladeshi mobile numbers: 01XXXXXXXXX, 8801XXXXXXXXX or +8801XXXXXXXXX, with optional spaces or dashes.
const BD_PHONE_PATTERN = /(?:\+?88[\s-]?)?01[3-9](?:[\s-]?\d){8}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_KEYS.has(normalised)) return true;
  return SENSITIVE_KEY_PARTS.some((part) => normalised.includes(part));
}

export function scrubText(text: string): string {
  return text
    .replace(BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(EMAIL_PATTERN, REDACTED)
    .replace(BD_PHONE_PATTERN, REDACTED);
}

export function redact(value: unknown): unknown {
  return redactValue(value, 0, new WeakSet());
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactValue(item, depth + 1, seen));
  }

  if (value instanceof Error) {
    const error: Record<string, unknown> = {
      type: value.name,
      message: scrubText(value.message),
    };
    if (value.stack) error.stack = scrubText(value.stack);
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') error.code = code;
    return error;
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = isSensitiveKey(key) ? REDACTED : redactValue(entry, depth + 1, seen);
  }
  return output;
}
