// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { start } from '../src/commands/start.js';
import type { ToolReport } from '../src/protocol/types.js';
import { clearSecrets } from '../src/redact.js';
import { writeConfig } from '../src/store.js';
import { FakeServer, TOKEN } from './fake-server.js';
import { FAKE_TOOLS, FAST, readText, tempHome, testIo, until } from './helpers.js';

/**
 * ticket #1520, end to end, with a FAKE `claude` (no real model call, no real login): a login that `claude auth status` calls fine and
 * every run then fails with a 401. Each test names what it proves; what none of them can prove is that the real CLI 2.1.104 emits
 * exactly this stream (the shape is the one a real run on a real Mac showed, written down in the ticket).
 */
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

let server: FakeServer;
let h: ReturnType<typeof tempHome>;
let stop: AbortController;
let running: Promise<number> | null = null;
let gate: string;
let gateDir: string;

beforeEach(async () => {
  clearSecrets();
  server = new FakeServer();
  await server.listen();
  h = tempHome();
  gateDir = mkdtempSync(join(tmpdir(), 'storyos-login-gate-'));
  gate = join(gateDir, 'login');
  stop = new AbortController();
  server.runnerStatus = 'active';
  writeConfig(h.home, { server: server.url, token: TOKEN, runnerId: 'runner-1', runnerName: 'Test', workspaceId: server.workspaceId, pairedAt: new Date().toISOString() });
});
afterEach(async () => {
  stop.abort();
  await running?.catch(() => undefined);
  running = null;
  await server.close();
  h.cleanup();
  rmSync(gateDir, { recursive: true, force: true });
});

function runner(extraEnv: Record<string, string> = {}, baseEnv: NodeJS.ProcessEnv = process.env) {
  const io = testIo();
  running = start({
    home: h.home,
    io,
    signal: stop.signal,
    detect: async () => FAKE_TOOLS,
    env: { ...baseEnv, STORYOS_RUNNER_CLAUDE_BIN: FAKE, FAKE_CLAUDE_MODE: 'login_gated', FAKE_CLAUDE_LOGIN_FILE: gate, ...extraEnv },
    ...FAST,
    // 40 ms between login tests, so "it notices by itself" is a test and not a 15-minute wait
    loop: { ...FAST.loop, loginProbeStepsMs: [40, 40] },
  });
  return io;
}

const heartbeats = (): Array<{ tools: ToolReport[] }> => server.callsTo('/heartbeat').filter((c) => !c.path.includes('/wakes/')).map((c) => ({ tools: c.body.tools as ToolReport[] }));
const lastClaude = (): ToolReport | undefined => heartbeats().at(-1)?.tools.find((t) => t.id === 'claude-code');

describe('a revoked Claude login (auth status says fine, every run gets a 401)', () => {
  it('the run says the login needs renewing, with the command; the Runner says it too, and claims nothing while it stands', async () => {
    writeFileSync(gate, 'revoked');
    const wake = server.enqueue();
    runner();
    await until(() => wake.completions.length === 1, 'the report');

    // THE RUN: a reason code, the exact command, no raw API body, and no session id to continue.
    const c = wake.completions[0]!;
    expect(c).toMatchObject({ exit: 'error', reason: 'login_expired' });
    expect(c.error).toContain('`claude /login`');
    expect(c.error).not.toContain('request_id');
    expect('session_id' in c).toBe(false);
    // the server put it back in the queue: it is waiting work, not a failed run
    expect(wake.status).toBe('queued');

    // THE RUNNER: its next heartbeat names the problem on the tool, and the tool is not "logged in" any more (its own status said true).
    await until(() => lastClaude()?.login !== undefined, 'a heartbeat that names the login problem');
    expect(lastClaude()).toMatchObject({ id: 'claude-code', logged_in: false, login: { state: 'needs_renewal', command: 'claude /login' } });
    expect(lastClaude()!.login!.since).toMatch(/^\d{4}-\d\d-\d\dT/);

    // NOT CLAIMING: with a wake waiting and the login still bad, the claim count stays where it was, however long we look. Several
    // login tests run in that time (40 ms steps) and none of them takes the wake.
    const claimsBefore = wake.claims;
    await new Promise((r) => setTimeout(r, 600));
    expect(wake.claims).toBe(claimsBefore);
    expect(wake.completions).toHaveLength(1);
  });

  it('waiting work runs after the person signs in again, with no restart and no new wake', async () => {
    writeFileSync(gate, 'revoked');
    const wake = server.enqueue();
    const io = runner();
    await until(() => wake.completions.length === 1, 'the failed attempt');
    await until(() => lastClaude()?.login !== undefined, 'the login problem reported');

    // The person runs `claude /login` in a terminal: the fake CLI is healthy from now on.
    writeFileSync(gate, 'ok');

    await until(() => wake.completions.length === 2, 'the same wake, run again');
    expect(wake.completions[1]).toMatchObject({ exit: 'ok', session_id: '5b2f7f6e-3c1a-4e55-9a37-0f1c2d3e4a5b' });
    expect(wake.claims).toBe(2);
    expect(wake.status).toBe('done');
    // and the Runner stops saying it: the heartbeat after the login works carries no login problem, and `logged_in` is the tool's own again
    await until(() => lastClaude()?.login === undefined && heartbeats().length > 2, 'a heartbeat without the problem');
    expect(lastClaude()).not.toHaveProperty('login');
    expect(lastClaude()!.logged_in).toBeUndefined();
    expect(readText(h.home.logFile)).toContain('the login works again');
    expect(io.all()).not.toContain('mn_run_');
  });

  it('a login that is still bad at the test stays waiting (several tests, no claim), then recovers', async () => {
    writeFileSync(gate, 'revoked');
    const wake = server.enqueue();
    runner();
    await until(() => wake.completions.length === 1, 'the failed attempt');
    await until(() => readText(h.home.logFile).includes('still needs renewing'), 'a login test that found it still bad');
    expect(wake.completions).toHaveLength(1);
    writeFileSync(gate, 'ok');
    await until(() => wake.completions.length === 2, 'the run after sign-in');
  });
});

describe('a Runner started from inside a Claude Code session behaves like one started in a normal terminal (ticket #1520)', () => {
  // What the parent session exported on the machine this was built on (names only, values invented). CLAUDE_CODE_SIMPLE is the
  // `--bare` switch: with it the CLI never reads the subscription login. The fake CLI models that, so a leak is a failed run.
  const PARENT_SESSION = {
    CLAUDECODE: '1',
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
    CLAUDE_CODE_EXECPATH: '/Applications/Claude.app/claude',
    CLAUDE_CODE_SESSION_ID: 'parent-session',
    CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: '1',
    CLAUDE_CODE_HOST_SESSION_ID: 'h-1',
    CLAUDE_AGENT_SDK_VERSION: '9.9.9',
    CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL: '1',
  };

  it('the run succeeds and the child saw none of the parent session\'s settings', async () => {
    const wake = server.enqueue();
    runner({ ...PARENT_SESSION, FAKE_CLAUDE_RECORD: join(gateDir, 'rec.json') });
    await until(() => wake.completions.length === 1, 'the report');
    // started in a normal terminal, this run works (nothing says revoked); started from the session with the leak it would 401
    expect(wake.completions[0]).toMatchObject({ exit: 'ok' });
    const seen = JSON.parse(readText(join(gateDir, 'rec.json'))) as { claudeEnv: Record<string, string> };
    for (const name of Object.keys(PARENT_SESSION)) expect(seen.claudeEnv, name).not.toHaveProperty(name);
    expect(readText(h.home.logFile)).toContain('started from inside another Claude Code session');
  });

  it('what the customer set for their own Runner survives: where their login lives, a token they made, their gateway', async () => {
    const wake = server.enqueue();
    runner({
      ...PARENT_SESSION,
      CLAUDE_CONFIG_DIR: '/Users/someone/.claude-work',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-customer-made-on-purpose',
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
      FAKE_CLAUDE_RECORD: join(gateDir, 'rec.json'),
    });
    await until(() => wake.completions.length === 1, 'the report');
    const seen = JSON.parse(readText(join(gateDir, 'rec.json'))) as { claudeEnv: Record<string, string> };
    expect(seen.claudeEnv).toMatchObject({
      CLAUDE_CONFIG_DIR: '/Users/someone/.claude-work',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-customer-made-on-purpose',
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
    });
    for (const name of Object.keys(PARENT_SESSION)) expect(seen.claudeEnv, name).not.toHaveProperty(name);
  });
});
