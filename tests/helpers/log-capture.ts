import { Writable } from 'node:stream';

import { createLogger, type Logger } from '../../src/lib/logger.js';

/** A logger that writes JSON lines into memory, so tests can assert on what would be logged. */
export function captureLogger(level: 'info' | 'debug' = 'info'): {
  logger: Logger;
  lines: () => string[];
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const logger = createLogger({ level }, stream);
  return {
    logger,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0),
  };
}
