import readline from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { resetAdminPassword } from '../src/modules/auth/adminReset.service.js';

export function parseCliArgs(argv) {
  let email = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--password' || arg === '-p' || arg.startsWith('--password=')) {
      throw new Error('Do not pass passwords as CLI arguments; provide it via private prompt or stdin.');
    }
    if (arg === '--email' || arg === '-e') {
      email = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--email=')) {
      email = arg.slice('--email='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { email };
}

export async function readHiddenLine(promptText, { input = process.stdin, output = process.stderr } = {}) {
  let muted = false;
  const mutedOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        output.write(chunk, encoding, callback);
      } else {
        callback();
      }
    },
  });

  const rl = readline.createInterface({
    input,
    output: mutedOutput,
    terminal: Boolean(input.isTTY),
  });

  try {
    return await new Promise((resolve, reject) => {
      rl.once('error', reject);
      rl.question(promptText, (answer) => {
        if (input.isTTY) output.write('\n');
        resolve(answer);
      });
      muted = true;
    });
  } finally {
    rl.close();
  }
}

export async function readLinesFromNonTty(input = process.stdin) {
  const chunks = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  return text.split(/\r?\n/);
}

export async function promptCredentials({ emailArg, defaultEmail, input = process.stdin, output = process.stderr } = {}) {
  let email = emailArg ?? defaultEmail ?? '';

  if (input.isTTY) {
    if (!email) {
      const rl = readline.createInterface({ input, output, terminal: true });
      try {
        email = await new Promise((resolve) => rl.question('Admin email: ', resolve));
      } finally {
        rl.close();
      }
    }
    const first = await readHiddenLine('New admin password (hidden): ', { input, output });
    const second = await readHiddenLine('Confirm new admin password (hidden): ', { input, output });
    if (first !== second) {
      throw new Error('Passwords do not match');
    }
    return { email: email.trim(), newPassword: first };
  }

  if (!email) {
    throw new Error('Admin email is required (--email <email> or ADMIN_EMAIL)');
  }
  const lines = await readLinesFromNonTty(input);
  if (lines.length === 0 || !lines[0]) {
    throw new Error('New password must be provided via stdin');
  }
  if (lines.length > 1 && lines[1] !== '' && lines[0] !== lines[1]) {
    throw new Error('Confirmation password on stdin line 2 does not match');
  }
  return { email: email.trim(), newPassword: lines[0] };
}

export async function runResetCli(argv, deps) {
  const { email: emailArg } = parseCliArgs(argv);
  const { email, newPassword } = await promptCredentials({
    emailArg,
    defaultEmail: deps.defaultEmail,
    input: deps.input,
    output: deps.output,
  });

  const updated = await resetAdminPassword(
    { email, newPassword },
    { withTx: deps.withTx, saltRounds: deps.saltRounds ?? 12 }
  );

  (deps.stdout || process.stdout).write(
    `Admin password reset succeeded for id=${updated.id} email=${updated.email} role=${updated.role}\n`
  );
  return updated;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const { withTx, pool } = await import('../src/config/db.js');
  const { env } = await import('../src/config/env.js');
  try {
    await runResetCli(process.argv.slice(2), {
      withTx,
      defaultEmail: process.env.ADMIN_EMAIL || env.adminEmail,
      saltRounds: env.isProd ? 12 : 10,
      input: process.stdin,
      output: process.stderr,
      stdout: process.stdout,
    });
  } catch (err) {
    process.stderr.write(`Admin password reset failed: ${err.code || err.message}\n`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
