import { Test } from '@nestjs/testing';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { HttpException } from '@nestjs/common';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { LinearService } from '../../src/integrations/linear.service';

/**
 * Boots the real AppModule against the test database (DATABASE_URL is set
 * pre-import by test/setup-env.ts), configured exactly like production.
 * Use `app.inject(...)` for requests.
 *
 * One exception, on purpose (ticket #1396): `POST .../integrations/linear/sync` answers 202 at once and the import goes on in the
 * background, but the ~20 Linear suites exist to check what an import DOES, so `app.inject` waits for that run and answers in the
 * shape the endpoint had when it ran inside the request (201 + the summary; the run's HttpException status + body on failure).
 * The 202 contract itself is tested through the underlying fastify instance, which this does not touch
 * (`app.getHttpAdapter().getInstance().inject`, see linear-sync-background.test.ts).
 *
 * The same, for the same reason, for `PUT .../integrations/linear/teams/:key/ownership` with owner `storyos` (ticket #1424): the cutover's
 * final read is a background job answering 202, and the suites that exist to check what a cutover DOES wait for it and read the answer it
 * had when it ran in the request (200 + the result; the failure's status + message). The 202 contract is tested through the fastify
 * instance, in linear-cutover-background.test.ts.
 */
export async function createTestApp(): Promise<NestFastifyApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ bodyLimit: 3 * 1024 * 1024 }), {
    logger: false,
  });
  configureApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  settleLinearSync(app);
  return app;
}

const LINEAR_SYNC_URL = /^\/api\/v1\/workspaces\/([0-9a-f-]{36})\/integrations\/linear\/sync(\?|$)/;
const LINEAR_CUTOVER_URL = /^\/api\/v1\/workspaces\/([0-9a-f-]{36})\/integrations\/linear\/teams\/([^/?]+)\/ownership(\?|$)/;

function settleLinearSync(app: NestFastifyApplication): void {
  const raw = app.inject.bind(app) as (opts: unknown) => Promise<{ statusCode: number; body: string; headers: unknown; json: () => unknown }>;
  const wrapped = async (opts: unknown) => {
    const res = await raw(opts);
    const o = opts as { method?: string; url?: string } | undefined;
    const method = o?.method?.toUpperCase();
    const cutover = method === 'PUT' ? LINEAR_CUTOVER_URL.exec(o?.url ?? '') : null;
    const ws = method === 'POST' ? LINEAR_SYNC_URL.exec(o?.url ?? '')?.[1] : cutover?.[1];
    if (!ws || res.statusCode !== 202) return res;
    const run = cutover ? app.get(LinearService).settledCutover(ws, decodeURIComponent(cutover[2]!)) : app.get(LinearService).settled(ws);
    if (!run) return res; // already finished and cleared: nothing to wait for (a test that wants the outcome reads the status)
    try {
      const summary = await run;
      return { statusCode: cutover ? 200 : 201, body: JSON.stringify(summary), headers: res.headers, json: () => summary };
    } catch (error) {
      // The error envelope the real filter writes ({ error: { code, message } }), reduced to what the suites read: the status and the message.
      const status = error instanceof HttpException ? error.getStatus() : 500;
      const detail = error instanceof HttpException ? error.getResponse() : null;
      const message = typeof detail === 'string' ? detail : typeof (detail as { message?: unknown } | null)?.message === 'string' ? (detail as { message: string }).message : 'Internal server error';
      const body = { error: { code: status === 409 ? 'conflict' : status === 422 ? 'validation_failed' : status === 500 ? 'internal_error' : 'error', message } };
      return { statusCode: status, body: JSON.stringify(body), headers: res.headers, json: () => body };
    }
  };
  (app as unknown as { inject: unknown }).inject = wrapped;
}
