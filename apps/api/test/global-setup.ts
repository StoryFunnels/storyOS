import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/**
 * Test database strategy (docs/architecture/overview.md → Testing):
 * - CI provides DATABASE_URL (GitHub Actions postgres service container)
 * - locally, Testcontainers spins up a disposable postgres:16-alpine
 * Migrations run once here; individual test files truncate what they touch.
 */
export default async function setup(project: TestProject) {
  let container: StartedPostgreSqlContainer | undefined;
  let url = process.env.DATABASE_URL;

  if (!url) {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    url = container.getConnectionUri();
  }

  const pool = new Pool({ connectionString: url });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  // Ticket #1521: the activity and version-history purges delete nothing until the status-history backfill has finished on the
  // installation. The suites that test WHAT a purge deletes run on an installation where it has (the usual one); the ones that test
  // the hold and the backfill itself use their own state row (`BACKFILL_CONFIG`) or the services' `backfill` seam, never this one.
  await pool.query(
    `INSERT INTO installation_state (key, value) VALUES ('status_history_backfill', '{"finishedAt":"2026-01-01T00:00:00.000Z","cursor":{"phase":"done","at":"-infinity","id":"00000000-0000-0000-0000-000000000000"}}'::jsonb) ON CONFLICT (key) DO NOTHING`,
  );
  await pool.end();

  project.provide('databaseUrl', url);

  return async () => {
    await container?.stop();
  };
}
