import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import '../config/env.js';
import { initDatabase } from '../db/init.js';
import { isDatabaseReady } from '../db/pool.js';
import { upsertSuperAdminRecord } from '../db/user.repo.js';
import { hashPassword } from '../services/auth.service.js';

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1].trim();
  }
  const prefix = `${flag}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  return inline ? inline.slice(prefix.length).trim() : undefined;
}

async function main() {
  let name = getArgValue('--name') || '';
  let email = getArgValue('--email') || '';
  let password = getArgValue('--password') || '';

  if (!name || !email || !password) {
    const rl = readline.createInterface({ input, output });
    try {
      if (!name) name = (await rl.question('Super Admin Name: ')).trim();
      if (!email) email = (await rl.question('Super Admin Email: ')).trim();
      if (!password) password = (await rl.question('Super Admin Password (min 8 chars): ')).trim();
    } finally {
      rl.close();
    }
  }

  if (!name) {
    throw new Error('Name is required');
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Valid email is required');
  }
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }

  await initDatabase();
  const passwordHash = await hashPassword(password);
  const created = await upsertSuperAdminRecord({
    name,
    email,
    passwordHash,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        storage: isDatabaseReady() ? 'Supabase PostgreSQL' : 'Local JSON',
        user: {
          id: created.id,
          name: created.name,
          email: created.email,
          role: created.role,
          isActive: created.isActive,
        },
      },
      null,
      2
    )
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('Failed to create Super Admin:', err instanceof Error ? err.message : err);
  process.exit(1);
});
