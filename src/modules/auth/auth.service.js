import bcrypt from 'bcrypt';
import { pool, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { signToken } from '../../middleware/auth.js';

const SALT_ROUNDS = env.isProd ? 12 : 10;

export async function registerUser({ name, email, password, role, lat, lng, capacity }) {
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const user = await withTx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO users (role, name, email, password_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, role, name, email, created_at`,
      [role, name, email, passwordHash]
    );
    const created = rows[0];
    if (!created) throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');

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
  if (env.isProd && (env.adminPassword.length < 16 || Buffer.byteLength(env.adminPassword) > 72 ||
      env.adminPassword === 'admin-dev-password' || !process.env.ADMIN_EMAIL)) {
    throw new Error('Set ADMIN_EMAIL and a private ADMIN_PASSWORD (16+ characters, up to 72 bytes)');
  }
  const passwordHash = await bcrypt.hash(env.adminPassword, SALT_ROUNDS);
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash)
     VALUES ('admin', 'System Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [env.adminEmail, passwordHash]
  );
  const { rows } = await pool.query("SELECT role, password_hash FROM users WHERE email = $1", [env.adminEmail]);
  if (rows[0]?.role !== 'admin' || !await bcrypt.compare(env.adminPassword, rows[0].password_hash)) {
    throw new Error('Configured admin does not match the existing account. Check credentials before restarting.');
  }
}
