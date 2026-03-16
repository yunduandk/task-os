import type { Config } from 'drizzle-kit';
import * as dotenv from 'dotenv';

dotenv.config({ path: process.env.DOTENV_CONFIG_PATH ?? '.env' });

if (!process.env.DATABASE_URL) {
  // drizzle-kit needs a DATABASE_URL at build time.
  // In dev, copy .env.example -> .env.
  // In tests, we set DATABASE_URL dynamically.
}

export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/task_os'
  }
} satisfies Config;
