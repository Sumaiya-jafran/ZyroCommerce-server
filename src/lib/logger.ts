import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

import { redact, scrubText } from './redact.js';

export type { Logger } from 'pino';

export interface LoggerConfig {
  level: LoggerOptions['level'];
  service?: string;
}

/**
 * Every log line passes through `redact`, so call sites cannot leak phone numbers,
 * addresses, emails or tokens even by accident.
 */
export function createLogger(config: LoggerConfig, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: config.level ?? 'info',
    base: { service: config.service ?? 'zyrocommerce-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => redact(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const cleaned = args.map((arg: unknown) =>
          typeof arg === 'string' ? scrubText(arg) : arg,
        );
        method.apply(this, cleaned as Parameters<typeof method>);
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
