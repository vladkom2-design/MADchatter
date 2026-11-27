import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { env } from '../config/env.js';
import { logger } from '../observability/logger.js';
import { schema } from './schema.js';

const { Pool } = pg;
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  application_name: 'madchatter-server',
});
pool.on('error', (error) => logger.error({ err: error }, 'Ошибка неиспользуемого соединения PostgreSQL'));
export const db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });
export async function checkDatabase(): Promise<void> { await pool.query('SELECT 1'); }
export async function closeDatabase(): Promise<void> { await pool.end(); }
