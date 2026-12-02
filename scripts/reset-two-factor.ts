/**
 * Clears two-step sign-in for one admin or staff account when nobody can do it in the admin
 * (for example the only admin lost their phone and backup codes). Run on the server:
 *
 *   ACCOUNT_EMAIL=owner@shop.com npm run admin:reset-two-factor
 *
 * The account is signed out everywhere and sets two-step sign-in up again at its next sign-in.
 * The reset is written to the audit log. Nothing personal is printed (A-110).
 */
import { z } from 'zod';

import { SYSTEM_ACTOR } from '../src/domain/actor.js';
import { createPrisma } from '../src/lib/prisma.js';
import { writeAudit } from '../src/modules/audit/service.js';
import { EmailInput } from '../src/modules/auth/schemas.js';
import { clearTwoFactor } from '../src/modules/auth/two-factor-service.js';

const Input = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ACCOUNT_EMAIL: EmailInput,
});

async function main(): Promise<void> {
  const parsed = Input.safeParse(process.env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Missing or invalid input: ${names}`);
  }
  const input = parsed.data;
  const prisma = createPrisma(input.DATABASE_URL);
  try {
    const user = await prisma.user.findUnique({ where: { email: input.ACCOUNT_EMAIL } });
    if (!user || user.role === 'CUSTOMER')
      throw new Error('No admin or staff account has this email.');
    if (!user.totpEnabledAt) {
      process.stdout.write('Two-step sign-in is not on for this account. Nothing changed.\n');
      return;
    }
    await prisma.$transaction(async (tx) => {
      await clearTwoFactor(tx, user.id);
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'TWO_FACTOR_CHANGED' },
      });
      await writeAudit(tx, {
        actor: SYSTEM_ACTOR,
        action: 'staff.two_factor.reset',
        entity: 'User',
        entityId: user.id,
      });
    });
    process.stdout.write(`Two-step sign-in cleared (account id ${user.id}).\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
