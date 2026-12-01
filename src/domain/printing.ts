/**
 * Name and number printing (Release 2, R2-3, FR-R2-11 to 13). Pure functions: the caller loads the
 * product's printing settings and passes them in.
 *
 * - A product offers printing only when staff switch it on. It then has one printing price per
 *   item (a name, a number or both cost the same), a longest name and a highest number.
 * - Names are printed in capital letters. They may hold the letters A to Z, spaces, full stops,
 *   hyphens and apostrophes, and must contain at least one letter. Spaces count toward the length.
 * - Numbers are whole numbers from 0 to the product's highest number (99 at most).
 */
import { AppError } from '../lib/errors.js';

export const PRINT_NAME_MAX_LIMIT = 20;
export const PRINT_NAME_DEFAULT_MAX = 12;
export const PRINT_NUMBER_MAX_LIMIT = 99;

export interface PrintSettings {
  enabled: boolean;
  /** Paisa per printed item. */
  price: number;
  nameMaxLength: number;
  numberMax: number;
}

export interface PrintRequest {
  name?: string | null | undefined;
  number?: number | null | undefined;
}

export interface Print {
  name: string | null;
  number: number | null;
}

export class PrintError extends AppError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(422, code, message, details);
    this.name = 'PrintError';
  }
}

const NAME_PATTERN = /^[A-Z .'-]+$/;

/** Trims, joins repeated spaces and capitalises. Returns null when nothing is left. */
export function tidyPrintName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const tidy = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  return tidy === '' ? null : tidy;
}

/**
 * Checks a shopper's print against the product's settings and returns it in its stored form.
 * Returns null when nothing is to be printed. Throws a 422 PrintError when it cannot be printed.
 */
export function normalisePrint(
  settings: PrintSettings,
  request: PrintRequest | null | undefined,
): Print | null {
  const name = tidyPrintName(request?.name);
  const number = request?.number ?? null;
  if (name === null && number === null) return null;
  if (!settings.enabled) {
    throw new PrintError(
      'PRINT_NOT_OFFERED',
      'Name and number printing is not offered on this jersey',
    );
  }
  if (name !== null) {
    if (!NAME_PATTERN.test(name) || !/[A-Z]/.test(name)) {
      throw new PrintError(
        'INVALID_PRINT_NAME',
        'Use English letters for the name (spaces, dots, hyphens and apostrophes are fine)',
      );
    }
    if (name.length > settings.nameMaxLength) {
      throw new PrintError(
        'PRINT_NAME_TOO_LONG',
        `The name can be at most ${String(settings.nameMaxLength)} characters, counting spaces`,
        { max: settings.nameMaxLength },
      );
    }
  }
  if (number !== null) {
    if (!Number.isSafeInteger(number) || number < 0 || number > settings.numberMax) {
      throw new PrintError(
        'INVALID_PRINT_NUMBER',
        `The number must be a whole number from 0 to ${String(settings.numberMax)}`,
        { max: settings.numberMax },
      );
    }
  }
  return { name, number };
}

/** Same print, same key: used to keep one cart line per size, colour and print. */
export function printKey(print: Print | null): string {
  if (!print) return '';
  return `${print.name ?? ''}|${print.number === null ? '' : String(print.number)}`;
}

/** How the print is shown on orders, invoices and packing slips, for example "MESSI 10". */
export function printLabel(print: Print | null): string | null {
  if (!print) return null;
  return [print.name, print.number === null ? null : String(print.number)]
    .filter((part) => part !== null)
    .join(' ');
}

/** Checks staff's printing settings for a product (admin editor). */
export function checkPrintSettings(settings: PrintSettings): void {
  if (!Number.isSafeInteger(settings.price) || settings.price < 0) {
    throw new PrintError('INVALID_PRINT_SETTINGS', 'The printing price must be 0 or more');
  }
  if (
    !Number.isSafeInteger(settings.nameMaxLength) ||
    settings.nameMaxLength < 1 ||
    settings.nameMaxLength > PRINT_NAME_MAX_LIMIT
  ) {
    throw new PrintError(
      'INVALID_PRINT_SETTINGS',
      `The longest name must be from 1 to ${String(PRINT_NAME_MAX_LIMIT)} characters`,
    );
  }
  if (
    !Number.isSafeInteger(settings.numberMax) ||
    settings.numberMax < 0 ||
    settings.numberMax > PRINT_NUMBER_MAX_LIMIT
  ) {
    throw new PrintError(
      'INVALID_PRINT_SETTINGS',
      `The highest number must be from 0 to ${String(PRINT_NUMBER_MAX_LIMIT)}`,
    );
  }
}
