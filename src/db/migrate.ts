import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pool } from './pool';

async function migrate(): Promise<void> {
  const schemaPath = path.join(__dirname, 'schema.sql');
  await pool.query(await readFile(schemaPath, 'utf8'));
  console.log('Database schema is up to date');
}

migrate().catch((error: unknown) => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
