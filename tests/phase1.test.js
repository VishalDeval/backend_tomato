import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { seedAdmin } from '../src/modules/auth/auth.service.js';
import { env } from '../src/config/env.js';

const app = createApp();

describe('Phase 1: Auth and eval actors', () => {
  beforeAll(async () => {
    await seedAdmin();
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  it('creates eval actors and verifies tokens work on protected route', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 3,
      });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(1);
    expect(res.body.riders[0].capacity).toBe(3);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(1);

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${res.body.customers[0].token}`);

    expect(meRes.status).toBe(200);
    expect(meRes.body.user.id).toBe(res.body.customers[0].id);
    expect(meRes.body.user.role).toBe('customer');
  });

  it('registers and logs in a user, and rejects missing/invalid token with 401', async () => {
    const email = `cust-${Date.now()}@tomato.test`;
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Test Cust', email, password: 'password123', role: 'customer' });

    expect(reg.status).toBe(201);
    expect(reg.body.token).toBeTruthy();

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'password123' });

    expect(login.status).toBe(200);
    expect(login.body.token).toBeTruthy();

    const unauth = await request(app).get('/api/auth/me');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('UNAUTHORIZED');
  });

  it('seeded admin can log in', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: env.adminEmail, password: env.adminPassword });

    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('admin');
  });
});
