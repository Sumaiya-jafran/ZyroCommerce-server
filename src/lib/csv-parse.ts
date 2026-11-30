/**
 * Small RFC 4180 CSV reader for admin imports: quoted cells, doubled quotes, CRLF or LF line ends,
 * an optional UTF-8 byte order mark. Returns rows of raw strings; blank lines are dropped.
 */
export class CsvParseError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
    this.name = 'CsvParseError';
  }
}

export function parseCsv(input: string): string[][] {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let i = 0;

  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
    cell = '';
  };

  while (i < text.length) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (cell !== '') throw new CsvParseError('A quote appears in the middle of a cell', line);
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      endRow();
      line += 1;
    } else {
      cell += ch;
    }
    i += 1;
  }
  if (quoted) throw new CsvParseError('A quoted cell is not closed', line);
  if (cell !== '' || row.length > 0) endRow();
  return rows;
}

/**
 * Undoes the export's formula guard: our export writes `'=...` for cells that start with
 * = + - @ tab or CR, so a leading quote before one of those is dropped again on import.
 */
export function unguardCell(value: string): string {
  return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}
