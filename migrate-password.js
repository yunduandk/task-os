#!/usr/bin/env node
// One-off migration script to add password_hash column to users table
import pg from 'pg';
const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL');
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL });

async function migrate() {
  try {
    // Check if column exists
    const checkResult = await pool.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'password_hash'
    `);

    if (checkResult.rows.length > 0) {
      console.log('password_hash column already exists');
      return;
    }

    // Add the column
    await pool.query(`
      ALTER TABLE users
      ADD COLUMN password_hash TEXT
    `);

    console.log('Successfully added password_hash column to users table');
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

migrate();
