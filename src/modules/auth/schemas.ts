import { z } from 'zod';

import { ALL_PERMISSIONS } from '../../domain/permissions.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './policy.js';

/** Trimmed and lower-cased before the format check, so " Rahim@Example.com " is accepted. */
export const EmailInput = z.string().trim().toLowerCase().pipe(z.email().max(254));
/** 32 random bytes, base64url: exactly 43 characters. */
export const TokenInput = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid token');
export const PasswordInput = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${String(PASSWORD_MIN_LENGTH)} characters`)
  .max(PASSWORD_MAX_LENGTH);
export const ReturnToInput = z.string().max(512).optional();

export const OkResponse = z.object({ status: z.literal('ok') });
export const AcceptedResponse = z.object({ status: z.literal('accepted') });

export const CustomerUserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string().nullable(),
});

export const StaffUserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string().nullable(),
  role: z.enum(['STAFF', 'ADMIN']),
});

export const PermissionSchema = z.enum(ALL_PERMISSIONS as [string, ...string[]]);

export const SessionListSchema = z.object({
  sessions: z.array(
    z.object({
      id: z.uuid(),
      signedInAt: z.date().transform((d) => d.toISOString()),
      lastUsedAt: z.date().transform((d) => d.toISOString()),
      expiresAt: z.date().transform((d) => d.toISOString()),
      userAgent: z.string().nullable(),
      current: z.boolean(),
    }),
  ),
});
