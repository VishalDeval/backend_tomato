import { describe, it, expect } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import bcrypt from 'bcrypt';
import { resetAdminPassword } from '../src/modules/auth/adminReset.service.js';
import { parseCliArgs, readHiddenLine, runResetCli } from '../scripts/reset-admin-password.js';

function createMockDb(initialUsers = []) {
  const users = initialUsers.map((u) => ({ ...u }));
  const queries = [];

  async function withTx(fn) {
    // Snapshot for transactional rollback on error
    const snapshot = users.map((u) => ({ ...u }));
    const client = {
      async query(sql, params = []) {
        queries.push({ sql, params });
        const normalized = sql.replace(/\s+/g, ' ').trim();

        if (normalized.startsWith('SELECT id, role, name, email FROM users WHERE email = $1 FOR UPDATE')) {
          const matches = users
            .filter((u) => u.email === params[0])
            .map((u) => ({ id: u.id, role: u.role, name: u.name, email: u.email }));
          return { rows: matches, rowCount: matches.length };
        }

        if (normalized.startsWith("UPDATE users SET password_hash = $1 WHERE id = $2 AND role = 'admin'")) {
          const [hash, id] = params;
          const idx = users.findIndex((u) => u.id === id && u.role === 'admin');
          if (idx === -1) return { rows: [], rowCount: 0 };
          users[idx] = { ...users[idx], password_hash: hash };
          const row = { id: users[idx].id, role: users[idx].role, email: users[idx].email };
          return { rows: [row], rowCount: 1 };
        }

        throw new Error(`Unexpected SQL in mock DB: ${normalized}`);
      },
    };

    try {
      return await fn(client);
    } catch (err) {
      users.length = 0;
      users.push(...snapshot);
      throw err;
    }
  }

  return { users, queries, withTx };
}

describe('Admin password reset service (synthetic & mocked)', () => {
  const adminId = '11111111-1111-4111-8111-111111111111';
  const customerId = '22222222-2222-4222-8222-222222222222';
  const validNewPw = 'Synthetic-Admin-Pass-2026!';

  it('preserves user id, role, name, email, and unrelated fields while updating password_hash inside FOR UPDATE tx', async () => {
    const oldHash = await bcrypt.hash('Old-Admin-Password-2025!', 4);
    const db = createMockDb([
      {
        id: adminId,
        role: 'admin',
        name: 'Primary Ops Admin',
        email: 'ops-admin@example.test',
        password_hash: oldHash,
        created_at: '2026-01-01T00:00:00Z',
        extra_note: 'preserve-me',
      },
    ]);

    const res = await resetAdminPassword(
      { email: 'ops-admin@example.test', newPassword: validNewPw },
      { withTx: db.withTx, saltRounds: 4 }
    );

    expect(res).toEqual({
      id: adminId,
      role: 'admin',
      email: 'ops-admin@example.test',
    });
    expect(res).not.toHaveProperty('password_hash');
    expect(res).not.toHaveProperty('newPassword');

    const updated = db.users[0];
    expect(updated.id).toBe(adminId);
    expect(updated.role).toBe('admin');
    expect(updated.name).toBe('Primary Ops Admin');
    expect(updated.email).toBe('ops-admin@example.test');
    expect(updated.created_at).toBe('2026-01-01T00:00:00Z');
    expect(updated.extra_note).toBe('preserve-me');

    expect(await bcrypt.compare(validNewPw, updated.password_hash)).toBe(true);
    expect(await bcrypt.compare('Old-Admin-Password-2025!', updated.password_hash)).toBe(false);
    expect(db.queries[0].sql).toContain('FOR UPDATE');
  });

  it('rolls back transaction if UPDATE fails mid-flight', async () => {
    const oldHash = await bcrypt.hash('Old-Admin-Password-2025!', 4);
    const db = createMockDb([
      {
        id: adminId,
        role: 'admin',
        name: 'Primary Ops Admin',
        email: 'ops-admin@example.test',
        password_hash: oldHash,
      },
    ]);

    const failingWithTx = async (fn) =>
      db.withTx(async (client) => {
        const wrapped = {
          async query(sql, params) {
            if (sql.includes('UPDATE users')) {
              throw new Error('simulated DB write failure');
            }
            return client.query(sql, params);
          },
        };
        return fn(wrapped);
      });

    await expect(
      resetAdminPassword(
        { email: 'ops-admin@example.test', newPassword: validNewPw },
        { withTx: failingWithTx, saltRounds: 4 }
      )
    ).rejects.toThrow('simulated DB write failure');

    expect(db.users[0].password_hash).toBe(oldHash);
  });

  it('refuses to reset non-admin accounts and leaves hash untouched', async () => {
    const custHash = await bcrypt.hash('Customer-Secret-2026!', 4);
    const db = createMockDb([
      {
        id: customerId,
        role: 'customer',
        name: 'Test Customer',
        email: 'cust@example.test',
        password_hash: custHash,
      },
    ]);

    await expect(
      resetAdminPassword(
        { email: 'cust@example.test', newPassword: validNewPw },
        { withTx: db.withTx, saltRounds: 4 }
      )
    ).rejects.toMatchObject({ code: 'NOT_ADMIN_ACCOUNT', status: 403 });

    expect(db.users[0].password_hash).toBe(custHash);
  });

  it('returns 404 ADMIN_NOT_FOUND when email does not exist', async () => {
    const db = createMockDb([]);
    await expect(
      resetAdminPassword(
        { email: 'missing-admin@example.test', newPassword: validNewPw },
        { withTx: db.withTx, saltRounds: 4 }
      )
    ).rejects.toMatchObject({ code: 'ADMIN_NOT_FOUND', status: 404 });
  });

  it('enforces production password rules without echoing plaintext in errors', async () => {
    const db = createMockDb([]);
    const badPasswords = [
      'Short1!',
      'admin-dev-password',
      'aaaaaaaaaaaaaaaaaaaa',
      'onlylowercase12345',
      'A'.repeat(73),
    ];

    for (const bad of badPasswords) {
      let caught;
      try {
        await resetAdminPassword(
          { email: 'ops-admin@example.test', newPassword: bad },
          { withTx: db.withTx, saltRounds: 4 }
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(caught.code).toBe('VALIDATION_ERROR');
      expect(caught.message).not.toContain(bad);
    }

    // Accepts a 24+ byte multi-class passphrase
    const dbPassphrase = createMockDb([
      {
        id: adminId,
        role: 'admin',
        name: 'Admin',
        email: 'ops-admin@example.test',
        password_hash: 'old',
      },
    ]);
    const ok = await resetAdminPassword(
      { email: 'ops-admin@example.test', newPassword: 'correct horse battery 2026' },
      { withTx: dbPassphrase.withTx, saltRounds: 4 }
    );
    expect(ok.id).toBe(adminId);
  });
});

describe('Admin password reset CLI (non-echoed, no leaks)', () => {
  it('rejects password CLI flags so secrets never appear in process args', () => {
    expect(() => parseCliArgs(['--email', 'a@b.test', '--password', 'secret'])).toThrow(/CLI arguments/);
    expect(() => parseCliArgs(['-p', 'secret'])).toThrow(/CLI arguments/);
    expect(() => parseCliArgs(['--password=secret'])).toThrow(/CLI arguments/);
  });

  it('suppresses character echo in TTY mode', async () => {
    const input = new PassThrough();
    input.isTTY = true;
    const chunks = [];
    const output = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });

    const promise = readHiddenLine('New admin password: ', { input, output });
    const secret = 'Tty-Secret-Pass-2026!';
    input.write(`${secret}\n`);
    input.end();

    const read = await promise;
    expect(read).toBe(secret);
    const printed = chunks.join('');
    expect(printed).toContain('New admin password: ');
    expect(printed).not.toContain(secret);
  });

  it('updates via non-TTY stdin pipe without printing password or hash to stdout/stderr', async () => {
    const adminId = '33333333-3333-4333-8333-333333333333';
    const db = createMockDb([
      {
        id: adminId,
        role: 'admin',
        name: 'Ops Admin',
        email: 'cli-admin@example.test',
        password_hash: 'old-hash',
      },
    ]);

    const secret = 'Cli-Pipe-Secret-2026!';
    const input = new PassThrough();
    input.isTTY = false;
    input.end(`${secret}\n${secret}\n`);

    const stdoutChunks = [];
    const stderrChunks = [];
    const stdout = new Writable({
      write(c, _e, cb) {
        stdoutChunks.push(c.toString('utf8'));
        cb();
      },
    });
    const output = new Writable({
      write(c, _e, cb) {
        stderrChunks.push(c.toString('utf8'));
        cb();
      },
    });

    const result = await runResetCli(['--email', 'cli-admin@example.test'], {
      withTx: db.withTx,
      saltRounds: 4,
      input,
      output,
      stdout,
    });

    expect(result).toEqual({ id: adminId, role: 'admin', email: 'cli-admin@example.test' });
    expect(await bcrypt.compare(secret, db.users[0].password_hash)).toBe(true);

    const outStr = stdoutChunks.join('') + stderrChunks.join('');
    expect(outStr).toContain(`id=${adminId}`);
    expect(outStr).not.toContain(secret);
    expect(outStr).not.toContain(db.users[0].password_hash);
  });

  it('fails if confirmation line on stdin does not match', async () => {
    const db = createMockDb([]);
    const input = new PassThrough();
    input.isTTY = false;
    input.end('First-Strong-Pass-2026!\nDifferent-Strong-Pass-2026!\n');

    await expect(
      runResetCli(['--email', 'cli-admin@example.test'], {
        withTx: db.withTx,
        saltRounds: 4,
        input,
        output: new PassThrough(),
        stdout: new PassThrough(),
      })
    ).rejects.toThrow('Confirmation password on stdin line 2 does not match');
  });
});
