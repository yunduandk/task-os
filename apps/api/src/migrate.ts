import * as dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDb } from './db/client.js';
import { runMigrations } from './db/migrator.js';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  // eslint-disable-next-line no-console
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const { db, pool } = createDb(DATABASE_URL);
const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(here, '..', 'drizzle');

await runMigrations({ db, migrationsFolder });
await pool.end();
