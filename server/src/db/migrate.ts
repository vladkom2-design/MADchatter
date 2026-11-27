import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type PoolClient } from 'pg';
import { env } from '../config/env.js';
import { logger } from '../observability/logger.js';

const { Pool } = pg;
const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), '../../migrations');
const advisoryLockId = 781_244_930;

async function migrate(): Promise<void> {
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5_000 });
  let client: PoolClient | undefined;
  let lockAcquired = false;
  try {
    client = await pool.connect();
    await client.query('SELECT pg_advisory_lock($1)', [advisoryLockId]);
    lockAcquired = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum_sha256 CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const filenames = (await readdir(migrationsDirectory)).filter((name) => /^\d{4}_[a-z0-9_-]+\.sql$/i.test(name)).sort();
    for (const filename of filenames) {
      const sql = await readFile(join(migrationsDirectory, filename), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query<{ checksum_sha256: string }>('SELECT checksum_sha256 FROM public.schema_migrations WHERE filename = $1', [filename]);
      if (existing.rowCount) {
        if (existing.rows[0]?.checksum_sha256 !== checksum) throw new Error(`Контрольная сумма применённой миграции изменилась: ${filename}`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations(filename, checksum_sha256) VALUES ($1, $2)', [filename, checksum]);
        await client.query('COMMIT');
        logger.info({ migration: filename }, 'Миграция применена');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    logger.info({ count: filenames.length }, 'Проверка миграций завершена');
  } finally {
    if (client && lockAcquired) await client.query('SELECT pg_advisory_unlock($1)', [advisoryLockId]).catch(() => undefined);
    client?.release();
    await pool.end();
  }
}
migrate().catch((error: unknown) => { logger.fatal({ err: error }, 'Ошибка применения миграций'); process.exit(1); });
