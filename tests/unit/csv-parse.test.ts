import { describe, expect, it } from 'vitest';

import { CsvParseError, parseCsv, unguardCell } from '../../src/lib/csv-parse.js';
import { csvRow } from '../../src/lib/csv.js';

describe('parseCsv', () => {
  it('reads quotes, doubled quotes, line breaks in cells, CRLF and a byte order mark', () => {
    const text = '\uFEFFa,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n\r\n1,,3\n';
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'say "hi"', 'two\nlines'],
      ['1', '', '3'],
    ]);
  });

  it('reads back what the export writes, including guarded formulas', () => {
    const values = ['=SUM(A1)', 'Dhaka, "Lions"', ' padded ', 'ঢাকা'];
    const [row] = parseCsv(csvRow(values));
    expect(row?.map(unguardCell)).toEqual(values);
  });

  it('refuses broken quoting', () => {
    expect(() => parseCsv('a,"b\n')).toThrow(CsvParseError);
    expect(() => parseCsv('a,b"c"\n')).toThrow(CsvParseError);
  });
});
