// #316: MUST be the first import — it loads apps/api/.env in development, and
// `env()` runs during Nest module init, i.e. while the imports below evaluate.
import './config/load-env';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { env } from './config/env';
import { buildOpenApiDocument } from './openapi.setup';
import { PlatformAdminService } from './admin/platform-admin.service';
import { StatusHistoryBackfillService } from './status-history/backfill-runner';

async function runMigrations() {
  const { Pool } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { migrate } = await import('drizzle-orm/node-postgres/migrator');
  const { join } = await import('node:path');
  const pool = new Pool({ connectionString: env().DATABASE_URL });
  await migrate(drizzle(pool), { migrationsFolder: join(__dirname, '..', 'drizzle') });
  // MN-087: retrofit the 'id' system field onto pre-existing databases. Must run
  // AFTER migrate() commits — Postgres forbids using the freshly-added 'id' enum
  // value in the same transaction it was added in. Idempotent (WHERE NOT EXISTS).
  await pool.query(`
    INSERT INTO fields (database_id, display_name, api_name, type, is_system, position)
    SELECT d.id, 'ID', 'id', 'id', true, -1 FROM databases d
    WHERE NOT EXISTS (SELECT 1 FROM fields f WHERE f.database_id = d.id AND f.api_name = 'id')
  `);
  await pool.end();

  console.log('migrations applied');
}

async function bootstrap() {
  if (env().RUN_MIGRATIONS) await runMigrations();
  // trustProxy is a NUMBER of hops, not `true` (MN-248). Caddy is the single
  // front proxy (MN-068), so trust exactly one hop: request.ip becomes the
  // address Caddy observed (the last entry Caddy appended to X-Forwarded-For).
  // Blanket-trusting (`true`) would honor the whole client-supplied XFF chain,
  // letting an attacker spoof their IP to scatter rate-limit buckets — the same
  // bypass one layer up.
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ bodyLimit: 3 * 1024 * 1024, trustProxy: 1 }), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  configureApp(app);
  app.enableShutdownHooks();

  // #331 operator guardrail: enabling MCP_OAUTH makes the hosted MCP endpoint
  // advertise OAuth on unauthenticated probes, which some connectors read as
  // "OAuth-only" and abandon a PAT they'd otherwise send. Existing PAT-based MCP
  // connections keep authenticating, but the OAuth flow MUST be tested end to end
  // and some clients may need reconnection.
  if (env().MCP_OAUTH) {
    app
      .get(Logger)
      .warn(
        'MCP_OAUTH is enabled: the hosted MCP endpoint now advertises OAuth. ' +
          'PAT (mn_pat_…) connections still authenticate, but verify the OAuth flow ' +
          'end to end and expect some connectors to need reconnection. See docs/self-hosting.md.',
      );
  }

  const platformAdminEmail = env().PLATFORM_ADMIN_EMAIL;
  if (platformAdminEmail) {
    await app.get(PlatformAdminService).seedFromEnv(platformAdminEmail);
  }

  const document = buildOpenApiDocument(app);
  app
    .getHttpAdapter()
    .getInstance()
    .get('/api/v1/openapi.json', async () => document);

  await app.listen(env().PORT, '0.0.0.0');

  // Ticket #1521: the status-history backfill runs by itself, once per installation, in the background. AFTER listen, and `start()`
  // returns at once, so neither the start-up nor the health check waits for it; it catches and logs its own failures and retries.
  app.get(StatusHistoryBackfillService).start();
}

void bootstrap();
