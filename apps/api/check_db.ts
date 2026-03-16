import { db } from './src/db/client.js';
import { sql } from 'drizzle-orm';

async function main() {
  try {
    const result = await db.execute(sql`
      SELECT column_name, data_type, udt_name
      FROM information_schema.columns
      WHERE table_name = 'lists' AND column_name = 'status'
    `);
    console.log('Status column:', result.rows);
  } catch (e) {
    console.error('Error:', e);
  }
  process.exit(0);
}

main();
