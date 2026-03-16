import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { createDb } from './client.js';

export async function runMigrations(opts: {
  db: ReturnType<typeof createDb>['db'];
  migrationsFolder: string;
}) {
  await migrate(opts.db, { migrationsFolder: opts.migrationsFolder });
}

