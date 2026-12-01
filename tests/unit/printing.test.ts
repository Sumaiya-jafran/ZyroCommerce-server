import { describe, expect, it } from 'vitest';

import {
  checkPrintSettings,
  normalisePrint,
  PrintError,
  printKey,
  printLabel,
  tidyPrintName,
  type PrintSettings,
} from '../../src/domain/printing.js';

const on: PrintSettings = { enabled: true, price: 25000, nameMaxLength: 12, numberMax: 99 };

function code(fn: () => unknown): string | null {
  try {
    fn();
  } catch (error) {
    if (error instanceof PrintError) return error.code;
    throw error;
  }
  return null;
}

describe('normalisePrint', () => {
  it('returns null when nothing is to be printed', () => {
    expect(normalisePrint(on, null)).toBeNull();
    expect(normalisePrint(on, { name: '   ', number: null })).toBeNull();
    expect(normalisePrint({ ...on, enabled: false }, { name: '' })).toBeNull();
  });

  it('capitalises names and joins repeated spaces', () => {
    expect(
      normalisePrint({ ...on, nameMaxLength: 20 }, { name: "  de  la o'neil-jr. ", number: 0 }),
    ).toEqual({
      name: "DE LA O'NEIL-JR.",
      number: 0,
    });
    expect(tidyPrintName(' a  b ')).toBe('A B');
  });

  it('allows a name only or a number only', () => {
    expect(normalisePrint(on, { name: 'Messi' })).toEqual({ name: 'MESSI', number: null });
    expect(normalisePrint(on, { number: 99 })).toEqual({ name: null, number: 99 });
  });

  it.each([
    [{ name: 'মেসি' }, 'INVALID_PRINT_NAME'],
    [{ name: 'R9' }, 'INVALID_PRINT_NAME'],
    [{ name: '...' }, 'INVALID_PRINT_NAME'],
    [{ name: 'ABCDEFGHIJKLM' }, 'PRINT_NAME_TOO_LONG'],
    [{ number: -1 }, 'INVALID_PRINT_NUMBER'],
    [{ number: 100 }, 'INVALID_PRINT_NUMBER'],
    [{ number: 1.5 }, 'INVALID_PRINT_NUMBER'],
  ])('refuses %j', (request, expected) => {
    expect(code(() => normalisePrint(on, request))).toBe(expected);
  });

  it('counts spaces toward the name length and follows the product limits', () => {
    expect(code(() => normalisePrint(on, { name: 'ABCDEF GHIJK' }))).toBeNull();
    expect(code(() => normalisePrint({ ...on, nameMaxLength: 5 }, { name: 'KANE' }))).toBeNull();
    expect(code(() => normalisePrint({ ...on, nameMaxLength: 3 }, { name: 'KANE' }))).toBe(
      'PRINT_NAME_TOO_LONG',
    );
    expect(code(() => normalisePrint({ ...on, numberMax: 23 }, { number: 24 }))).toBe(
      'INVALID_PRINT_NUMBER',
    );
  });

  it('refuses any print when the product has printing off', () => {
    expect(code(() => normalisePrint({ ...on, enabled: false }, { number: 10 }))).toBe(
      'PRINT_NOT_OFFERED',
    );
  });
});

describe('printKey and printLabel', () => {
  it('builds one key per print and a readable label', () => {
    expect(printKey(null)).toBe('');
    expect(printKey({ name: 'MESSI', number: 10 })).toBe('MESSI|10');
    expect(printKey({ name: null, number: 7 })).toBe('|7');
    expect(printLabel({ name: 'MESSI', number: 10 })).toBe('MESSI 10');
    expect(printLabel({ name: null, number: 0 })).toBe('0');
    expect(printLabel(null)).toBeNull();
  });
});

describe('checkPrintSettings', () => {
  it('accepts the defaults and refuses out-of-range limits', () => {
    expect(
      code(() => {
        checkPrintSettings(on);
      }),
    ).toBeNull();
    expect(
      code(() => {
        checkPrintSettings({ ...on, nameMaxLength: 0 });
      }),
    ).toBe('INVALID_PRINT_SETTINGS');
    expect(
      code(() => {
        checkPrintSettings({ ...on, nameMaxLength: 21 });
      }),
    ).toBe('INVALID_PRINT_SETTINGS');
    expect(
      code(() => {
        checkPrintSettings({ ...on, numberMax: 100 });
      }),
    ).toBe('INVALID_PRINT_SETTINGS');
    expect(
      code(() => {
        checkPrintSettings({ ...on, price: -1 });
      }),
    ).toBe('INVALID_PRINT_SETTINGS');
  });
});
