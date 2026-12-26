import bcrypt from 'bcrypt';
import { z } from 'zod';
import { AppError } from '../../middleware/errors.js';

const WEAK_PASSWORDS = new Set([
  'admin-dev-password',
  'change-me',
  'password',
  'password123',
  'admin123456789012',
]);

function hasSufficientComplexity(password) {
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(password)) classes += 1;

  if (classes >= 3) return true;
  if (Buffer.byteLength(password, 'utf8') >= 24 && classes >= 2) return true;
  return false;
}

export const adminResetInputSchema = z.object({
  email: z.string().trim().email('Valid admin email is required'),
  newPassword: z
    .string()
    .min(16, 'New password must be at least 16 characters')
    .refine((val) => Buffer.byteLength(val, 'utf8') <= 72, 'New password must be at most 72 UTF-8 bytes')
    .refine((val) => val.trim().length > 0, 'New password cannot be blank')
    .refine((val) => !WEAK_PASSWORDS.has(val.toLowerCase()), 'New password is too weak or uses a disallowed default')
    .refine((val) => !/^(.)\1+$/.test(val), 'New password cannot consist of a single repeated character')
    .refine(hasSufficientComplexity, 'New password must include at least 3 character classes (upper, lower, digit, symbol), or be a 24+ byte passphrase with 2+ classes'),
});

/**
 * Atomically updates only the password_hash of an existing admin account,
 * preserving user id, role, name, email, and all related records.
 */
export async function resetAdminPassword(
  input,
  { withTx, hashFn = bcrypt.hash, saltRounds = 12 } = {}
) {
  if (typeof withTx !== 'function') {
    throw new Error('withTx transaction helper is required');
  }

  const parsed = adminResetInputSchema.safeParse(input);
  if (!parsed.success) {
    const messages = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`);
    throw new AppError(400, 'VALIDATION_ERROR', messages.join('; '));
  }

  const { email, newPassword } = parsed.data;

  return withTx(async (client) => {
    const { rows } = await client.query(
      'SELECT id, role, name, email FROM users WHERE email = $1 FOR UPDATE',
      [email]
    );

    if (rows.length === 0) {
      throw new AppError(404, 'ADMIN_NOT_FOUND', 'Admin account not found');
    }
    if (rows.length > 1) {
      throw new AppError(409, 'AMBIGUOUS_ACCOUNT', 'Multiple accounts matched email');
    }

    const user = rows[0];
    if (user.role !== 'admin') {
      throw new AppError(403, 'NOT_ADMIN_ACCOUNT', 'Refusing reset: target user does not have admin role');
    }

    const passwordHash = await hashFn(newPassword, saltRounds);

    const updated = await client.query(
      `UPDATE users
       SET password_hash = $1
       WHERE id = $2 AND role = 'admin'
       RETURNING id, role, email`,
      [passwordHash, user.id]
    );

    if (updated.rowCount !== 1 || updated.rows[0].id !== user.id || updated.rows[0].role !== 'admin') {
      throw new AppError(500, 'RESET_FAILED', 'Unexpected row state during admin password update');
    }

    return {
      id: updated.rows[0].id,
      role: updated.rows[0].role,
      email: updated.rows[0].email,
    };
  });
}
