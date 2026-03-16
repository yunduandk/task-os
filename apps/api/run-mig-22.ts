import * as dotenv from 'dotenv';
import { createDb } from './src/db/client.js';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const { db, pool } = createDb(DATABASE_URL);

await db.execute(`
  ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS tasks_assignee_agent_idx ON tasks(workspace_id, assignee_agent_id);
`);

console.log('Migration 0022 completed');
await pool.end();
