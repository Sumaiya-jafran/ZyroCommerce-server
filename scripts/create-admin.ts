/**
 * Creates the first admin account. Run once per environment:
 *
 *   ADMIN_EMAIL=owner@shop.com ADMIN_NAME="Shop Owner" ADMIN_PASSWORD='...' npm run admin:create
 *
 * The password comes from an environment variable, not a command-line argument, so it does not
 * appear in the process list. Nothing personal is printed.
 */
import { z } from 'zod';

import { SYSTEM_ACTOR } from '../src/domain/actor.js';
import { createPrisma } from '../src/lib/prisma.js';
import { writeAudit } from '../src/modules/audit/service.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { EmailInput, PasswordInput } from '../src/modules/auth/schemas.js';

const Input = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ADMIN_EMAIL: EmailInput,
  ADMIN_NAME: z.string().trim().min(1).max(120),
  ADMIN_PASSWORD: PasswordInput,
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
    const existing = await prisma.user.findUnique({ where: { email: input.ADMIN_EMAIL } });
    if (existing)
      throw new Error('An account with this email already exists. Use password reset instead.');
    const passwordHash = await hashPassword(input.ADMIN_PASSWORD);
    const admin = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.ADMIN_EMAIL,
          name: input.ADMIN_NAME,
          role: 'ADMIN',
          passwordHash,
          emailVerifiedAt: new Date(),
        },
      });
      await writeAudit(tx, {
        actor: SYSTEM_ACTOR,
        action: 'staff.account.create',
        entity: 'User',
        entityId: user.id,
        after: { role: 'ADMIN' },
      });
      return user;
    });
    process.stdout.write(`Admin account created (id ${admin.id}).\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Failed'}\n`);
  process.exit(1);
});
