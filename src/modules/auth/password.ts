import { hash, verify } from '@node-rs/argon2';

/**
 * argon2id with m=19 MiB, t=2, p=1 (OWASP Password Storage Cheat Sheet minimum; decisions.md A-09).
 * These are also the library defaults, stated here so an upgrade cannot change them silently.
 */
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

let dummyHash: Promise<string> | undefined;

/**
 * Verifies a password. With no stored hash it still runs one verification against a dummy hash,
 * so response time does not reveal whether the account exists.
 */
export async function verifyPassword(
  storedHash: string | null,
  password: string,
): Promise<boolean> {
  if (storedHash === null) {
    dummyHash ??= hash('not-a-real-password-for-timing', OPTIONS);
    await verify(await dummyHash, password).catch(() => false);
    return false;
  }
  try {
    return await verify(storedHash, password);
  } catch {
    return false;
  }
}
