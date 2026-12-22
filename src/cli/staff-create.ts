/**
 * Creates a staff account for the admin console (A01).
 *
 *   npm run staff:create -- --email ops@example.com --role PLATFORM_ADMIN
 *
 * Prints a one-time temporary password. At first sign-in the staff member
 * sets up an authenticator app (TOTP) and must choose a new password.
 * Roles: SUPPORT, OPERATIONS, PLATFORM_ADMIN (repeat --role for several).
 */
import { PrismaClient } from '@prisma/client';
import { parseArgs } from 'node:util';
import { createStaffAccount } from '../modules/admin/staff-admin.service.js';

const { values } = parseArgs({
  options: { email: { type: 'string' }, role: { type: 'string', multiple: true } },
});

if (!values.email || !values.role?.length || !/^[^@\s]+@[^@\s]+$/.test(values.email)) {
  console.error('Usage: npm run staff:create -- --email <email> --role <SUPPORT|OPERATIONS|PLATFORM_ADMIN> [--role …]');
  process.exit(2);
}

const prisma = new PrismaClient();
try {
  const { staffId, temporaryPassword } = await prisma.$transaction(async (tx) => {
    const created = await createStaffAccount(tx, values.email!, values.role!);
    await tx.auditEntry.create({
      data: {
        action: 'STAFF_CREATED',
        targetType: 'staff',
        targetId: created.staffId,
        requestId: 'cli:staff-create',
        reason: 'Created from the command line',
        metadata: { roles: values.role!, via: 'cli' },
      },
    });
    return created;
  });
  console.log(`Staff account created: ${values.email} (${staffId})`);
  console.log(`Temporary password (shown once): ${temporaryPassword}`);
  console.log('Sign in to the admin console, set up two-step verification, then choose a new password.');
} catch (e) {
  const err = e as { response?: { message?: string }; message?: string };
  console.error(`Could not create the staff account: ${err.response?.message ?? err.message ?? String(e)}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
