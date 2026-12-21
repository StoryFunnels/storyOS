import { describe, expect, it } from 'vitest';
// 'http', not 'node:http': pino-http augments the "http" module's IncomingMessage
// (id/log), and on an older hoisted @types/node `node:http` is a separate
// declaration the augmentation never reaches. apps/api has no @types/node of its
// own, so which version it sees is whatever pnpm happens to hoist (ticket #1278).
import { createServer } from 'http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { pinoHttp } from 'pino-http';
import { redactUrl, requestLogRedaction } from './request-logging';

type Paths = typeof requestLogRedaction;

/**
 * #1078 — drive the real pino-http options app.module.ts uses through a real
 * HTTP request and read the line it writes, so the test fails if the
 * serializer is not wired (not just if redactUrl is wrong).
 */
async function logLineFor(
  path: string,
  headers: Record<string, string> = {},
  opts: { options?: Paths; resHeaders?: Record<string, string> } = {},
): Promise<string> {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  const logger = pinoHttp({ ...(opts.options ?? requestLogRedaction), level: 'info' }, sink);
  const server = createServer((req, res) => {
    logger(req, res);
    for (const [k, v] of Object.entries(opts.resHeaders ?? {})) res.setHeader(k, v);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).text();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return lines.join('');
}

describe('request log redaction (#1078)', () => {
  it.each([
    ['/api/v1/auth/reset-password/RESETTOKEN123?callbackURL=https%3A%2F%2Fapp', 'RESETTOKEN123'],
    ['/api/v1/auth/verify-email?token=eyJhbGciOiJIUzI1NiJ9.JWTPAYLOAD.SIG', 'JWTPAYLOAD'],
    ['/api/v1/files/f1/download?expires=1800000000&sig=SIGNATUREVALUE', 'SIGNATUREVALUE'],
    ['/api/v1/public/views/SHARETOKEN42', 'SHARETOKEN42'],
    ['/api/v1/public/forms/FORMTOKEN42/relations/fld_1', 'FORMTOKEN42'],
    ['/api/v1/connections/oauth/callback?code=OAUTHCODE&state=STATEVALUE', 'OAUTHCODE'],
  ])('a credential in %s never reaches the log', async (path, secret) => {
    const line = await logLineFor(path);
    expect(line).toContain('"url"');
    expect(line).not.toContain(secret);
  });

  it('keeps what a log line is for: the route, the parameter names, and the header censor', async () => {
    const line = await logLineFor('/api/v1/files/f1/download?expires=1&sig=abc', {
      authorization: 'Bearer mn_pat_SECRET',
    });
    expect(line).toContain('/api/v1/files/f1/download?expires=[redacted]&sig=[redacted]');
    expect(line).not.toContain('mn_pat_SECRET');
  });

  it('leaves an ordinary path untouched', () => {
    expect(redactUrl('/api/v1/workspaces/ws_1/databases/db_1/records')).toBe(
      '/api/v1/workspaces/ws_1/databases/db_1/records',
    );
    expect(redactUrl('/api/v1/public/forms/[redacted]/relations/fld_1')).toBe(
      '/api/v1/public/forms/[redacted]/relations/fld_1',
    );
  });
});

describe('request log header redaction (ticket #1467)', () => {
  const secrets = {
    'x-web-forward-secret': 'FWDSECRETVALUE',
    'x-sign-session': 'SIGNSESSIONVALUE',
    'x-foo-token': 'FOOTOKENVALUE',
  };

  it('censors the shared forward secret, the signer session and any made-up token header; the value never appears', async () => {
    const line = await logLineFor('/api/v1/public/sign/x', secrets);
    for (const value of Object.values(secrets)) expect(line).not.toContain(value);
    for (const name of Object.keys(secrets)) expect(line).toContain(`"${name}":"[redacted]"`);
  });

  it('the name rule alone catches a header nobody listed (explicit paths removed)', async () => {
    const nameRuleOnly = {
      ...requestLogRedaction,
      redact: { paths: [] as string[], censor: requestLogRedaction.redact.censor },
    };
    const line = await logLineFor('/p', secrets, { options: nameRuleOnly });
    for (const value of Object.values(secrets)) expect(line).not.toContain(value);
  });

  it('the explicit paths alone censor the two named headers (name rule removed)', async () => {
    const pathsOnly = { ...requestLogRedaction, serializers: {} };
    const line = await logLineFor('/p', secrets, { options: pathsOnly as unknown as Paths });
    expect(line).not.toContain('FWDSECRETVALUE');
    expect(line).not.toContain('SIGNSESSIONVALUE');
  });

  it('keeps the headers a log line is for', async () => {
    const line = await logLineFor('/p', {
      'user-agent': 'Mozilla/5.0 KEEPUA',
      'x-signer-ip': '203.0.113.7',
      'x-signer-user-agent': 'SignerBrowser/1',
      'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.9',
      'x-request-id': 'req_keepme',
    });
    for (const kept of ['KEEPUA', '203.0.113.7', 'SignerBrowser/1', 'application/json', '198.51.100.9', 'req_keepme']) {
      expect(line).toContain(kept);
    }
  });

  it('censors a credential-named header on the response too, and keeps the ordinary ones', async () => {
    const line = await logLineFor('/p', {}, { resHeaders: { 'x-sign-session': 'RESSESSIONVALUE', 'set-cookie': 'sid=RESCOOKIE', 'x-trace': 'KEEPTRACE' } });
    expect(line).not.toContain('RESSESSIONVALUE');
    expect(line).not.toContain('RESCOOKIE');
    expect(line).toContain('KEEPTRACE');
  });
});

describe('request log scrubs Stripe keys from log MESSAGES (ticket #1470)', () => {
  const KEY = 'rk_li' + 've_51NabcdEFGH1234567890zzzz';

  async function linesFrom(options: Paths, log: (logger: ReturnType<typeof pinoHttp>['logger']) => void): Promise<string> {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const middleware = pinoHttp({ ...options, level: 'info' }, sink);
    log(middleware.logger);
    await new Promise((resolve) => setImmediate(resolve));
    return lines.join('');
  }

  it('a key quoted in a plain message, an Error, a nested object and a template string never reaches the output', async () => {
    const out = await linesFrom(requestLogRedaction, (logger) => {
      logger.warn(`source s1 tick failed: Error: Invalid API Key provided: ${KEY}`);
      logger.error(new Error(`Stripe said no to ${KEY}`));
      logger.info({ provider_response: { error: { message: `The key '${KEY}' lacks permission` } }, list: [KEY] }, 'stripe call');
      logger.warn('whsec_AbCdEf123456 and sk_test_ABCDEFGH12345678 too');
    });
    expect(out).not.toContain(KEY);
    expect(out).not.toContain('51NabcdEFGH1234567890zzzz');
    expect(out).not.toContain('whsec_AbCdEf123456');
    expect(out).not.toContain('sk_test_ABCDEFGH12345678');
    expect(out).toContain('[redacted stripe key]'); // and it is still a log line about the same event
    expect(out).toContain('source s1 tick failed');
  });

  it('MUTATION: without the hook the same call leaks, so the test above is not vacuous', async () => {
    const out = await linesFrom({ ...requestLogRedaction, hooks: {} } as Paths, (logger) => {
      logger.warn(`source s1 tick failed: Invalid API Key provided: ${KEY}`);
    });
    expect(out).toContain(KEY);
  });
});
