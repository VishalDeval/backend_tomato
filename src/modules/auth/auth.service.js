import bcrypt from 'bcrypt';
import { pool, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { signToken } from '../../middleware/auth.js';

const SALT_ROUNDS = 10;

export async function registerUser({ name, email, password, role, lat, lng, capacity }) {
  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rowCount > 0) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const user = await withTx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO users (role, name, email, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, role, name, email, created_at`,
      [role, name, email, passwordHash]
    );
    const created = rows[0];

    if (role === 'restaurant') {
      await client.query(
        'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)',
        [created.id, lat ?? 28.98, lng ?? 77.70]
      );
    } else if (role === 'rider') {
      await client.query(
        'INSERT INTO riders (user_id, capacity) VALUES ($1, $2)',
        [created.id, capacity ?? 2]
      );
    }

    return created;
  });

  const token = signToken(user);
  return { user, token };
}

export async function loginUser({ email, password }) {
  const { rows } = await pool.query(
    'SELECT id, role, name, email, password_hash FROM users WHERE email = $1',
    [email]
  );
  if (rows.length === 0) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const user = rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const token = signToken(user);
  return {
    user: { id: user.id, role: user.role, name: user.name, email: user.email },
    token,
  };
}

export async function seedAdmin() {
  const passwordHash = await bcrypt.hash(env.adminPassword, SALT_ROUNDS);
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash)
     VALUES ('admin', 'System Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [env.adminEmail, passwordHash]
  );
}
