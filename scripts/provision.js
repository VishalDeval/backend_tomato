import { z } from 'zod';
import { registerUser } from '../src/modules/auth/auth.service.js';
import { pool } from '../src/config/db.js';

const account = z.object({
  role: z.enum(['restaurant', 'rider']),
  name: z.string().trim().min(1).max(100),
  email: z.string().email(),
  password: z.string().min(16).refine(s => Buffer.byteLength(s) <= 72),
  lat: z.number().min(-85.05112878).max(85.05112878).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
}).refine(a => a.role !== 'restaurant' || (a.lat != null && a.lng != null));
try {
  const { user } = await registerUser(account.parse(JSON.parse(process.env.STAFF_ACCOUNT || '{}')));
  console.log('Created', user.role, user.id);
} catch (err) {
  console.error('Staff provisioning failed', err.code || 'Check STAFF_ACCOUNT and database settings');
  process.exitCode = 1;
} finally {
  await pool.end();
}
