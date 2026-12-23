// SPDX-License-Identifier: Apache-2.0
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { start } from '../src/commands/start.js';
import { clearSecrets } from '../src/redact.js';
import { writeConfig } from '../src/store.js';
import { FakeServer, TOKEN } from './fake-server.js';
import { FAKE_TOOLS, FAST, readText, tempHome, testIo, until } from './helpers.js';

/**
 * The whole path with the Claude Code adapter chosen the way a person chooses it: the server says `chosen_tool: claude-code`, the
 * Runner builds the adapter itself (nothing injected), claims a wake from a fake StoryOS, runs a FAKE `claude` and reports. What this
 * does not show: a real `claude` (it was logged out on the build machine) and the real server's requeue (see the PR's NOT VERIFIED).
 */
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

let server: FakeServer;
let h: ReturnType<typeof tempHome>;
let stop: AbortController;
let running: Promise<number> | null = null;

beforeEach(async () => {
  clearSecrets();
  server = new FakeServer();
  await server.listen();
  h = tempHome();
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
});

function runner(mode: string, extraEnv: Record<string, string> = {}) {
  const io = testIo();
  running = start({
    home: h.home,
    io,
    signal: stop.signal,
    detect: async () => FAKE_TOOLS,
    env: { ...process.env, STORYOS_RUNNER_CLAUDE_BIN: FAKE, FAKE_CLAUDE_MODE: mode, ...extraEnv },
    ...FAST,
  });
  return io;
}

describe('Claude Code adapter through the claim loop', () => {
  it('a wake runs, and the report carries tokens, the session id and the summary', async () => {
    const wake = server.enqueue();
    const io = runner('success');
    await until(() => wake.completions.length === 1, 'the report');
    const c = wake.completions[0]!;
    expect(c).toMatchObject({ exit: 'ok', usage: { tokens_in: 600, tokens_out: 77 }, session_id: '5b2f7f6e-3c1a-4e55-9a37-0f1c2d3e4a5b', tool_version: 'claude-code 2.1.104' });
    expect(c.summary).toBe('Commented on #12 and moved it to Review.');
    // ticket #1486: the estimated cost and the model are on the wire exactly as the CLI reported them.
    expect(c).toMatchObject({ estimated_cost_usd: 0.01, model: 'claude-fake' });
    const log = readText(h.home.logFile);
    expect(log).toContain('claude-code ok');
    for (const text of [io.all(), log]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('SECRET-LOOKING-INPUT-NEVER-LOGGED');
    }
  });

  it('a limit stop is reported with the reset time (the server then queues the wake until then)', async () => {
    const wake = server.enqueue();
    const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
    runner('limit', { FAKE_CLAUDE_RESET: String(reset) });
    await until(() => wake.completions.length === 1, 'the report');
    expect(wake.completions[0]).toMatchObject({ exit: 'limit_reached', limit_reached_until: new Date(reset * 1000).toISOString() });
  });

  it('the credential the server issued reaches the session through its environment and nowhere else it could be read afterwards', async () => {
    const wake = server.enqueue();
    runner('success');
    await until(() => wake.completions.length === 1, 'the report');
    const folder = join(h.home.agents, server.workspaceId, wake.agentId);
    // The MCP config file is gone, and the log has no credential.
    expect(readText(join(folder, `.storyos-mcp-${wake.id}.json`))).toBe('');
    expect(readText(h.home.logFile)).not.toMatch(/mn_(run|agt)_[A-Za-z0-9]{8,}/);
  });
});

describe('ticket #1497: the Runner reports each step while the run is going', () => {
  const RECORD = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
  const DB = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const DOC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('the server receives a verb and a target per tool use, in order, and none of the content', async () => {
    const wake = server.enqueue();
    const io = runner('steps');
    await until(() => wake.completions.length === 1, 'the report');
    expect(wake.completions[0]).toMatchObject({ exit: 'ok' });
    expect(wake.steps.map((s) => [s.seq, s.tool, s.target ?? null])).toEqual([
      [1, 'get_record', { kind: 'record', id: RECORD }],
      [2, 'search', null],
      [3, 'get_document', { kind: 'document', id: DOC }],
      [4, 'get_record', null],
      [5, 'native_bash', null],
      [6, 'other', null],
      [7, 'add_comment', { kind: 'record', id: RECORD }],
    ]);
    const wire = JSON.stringify(wake.steps) + io.all() + readText(h.home.logFile);
    for (const never of ['REASONING-THAT-MUST-NEVER-LEAVE', 'FILE-CONTENTS-OR-RECORD-TEXT-NEVER-REPORTED', 'SEARCH-TEXT-NEVER-REPORTED', 'SHELL-COMMAND-NEVER-REPORTED', 'COMMENT-BODY-NEVER-REPORTED', 'id_rsa']) {
      expect(wire, never).not.toContain(never);
    }
    expect(DB).toBeTruthy();
  });

  it.each(['down', 'missing'] as const)('a steps endpoint that is %s does not fail the run or change its report', async (mode) => {
    server.stepsMode = mode;
    const wake = server.enqueue();
    runner('steps');
    await until(() => wake.completions.length === 1, 'the report');
    expect(wake.completions[0]).toMatchObject({ exit: 'ok', summary: 'Commented on #12 and moved it to Review.' });
    expect(wake.steps).toEqual([]);
  });

  it('a steps endpoint that never answers delays the report by at most a few seconds', async () => {
    server.stepsMode = 'hang';
    const wake = server.enqueue();
    const t0 = Date.now();
    runner('steps');
    await until(() => wake.completions.length === 1, 'the report', 12_000);
    expect(wake.completions[0]).toMatchObject({ exit: 'ok' });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});
