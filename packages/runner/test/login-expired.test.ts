// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code/index.js';
import { CUSTOMER_CLAUDE_ENV, PARENT_SESSION_ENV, isParentSessionVariable, removedParentSession, withoutParentSession } from '../src/adapters/claude-code/env.js';
import { interpret, newStreamState, readLine, readLoginFailure } from '../src/adapters/claude-code/events.js';
import { applyLogin, toCompleteRequest } from '../src/claim-loop.js';
import type { AdapterResult } from '../src/adapters/types.js';

/** ticket #1520: the pure parts: what counts as a login failure, which settings are a parent session's, and what goes on the wire. */
const NO_OUTCOME = { code: 1, killedBy: null, timedOut: false, aborted: false, stderr: '' };

function failedRun(text: string, extra: { assistantError?: string; stderr?: string; assistantText?: string } = {}) {
  const state = newStreamState();
  if (extra.assistantError) readLine(state, JSON.stringify({ type: 'assistant', error: extra.assistantError, message: { content: [{ type: 'text', text: extra.assistantText ?? '' }] } }));
  readLine(state, JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's-1' }));
  return { state, outcome: { ...NO_OUTCOME, stderr: extra.stderr ?? '' } };
}

describe('what counts as "the login needs renewing" (tolerant to the CLI\'s wording)', () => {
  it.each([
    ['the captured shape: revoked', 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked"}}'],
    ['expired', 'API Error: 401 {"error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}'],
    ['a plain 401 beside a word about the token', 'Request failed with status 401: token is no longer valid'],
    ['401 Unauthorized', '401 Unauthorized'],
    ['asks for /login', 'Invalid API key · Please run /login'],
    ['not logged in', 'Not logged in · Please run /login'],
    ['another casing', 'OAUTH TOKEN HAS BEEN REVOKED (401)'],
  ])('%s', (_name, text) => {
    const { state, outcome } = failedRun(text);
    expect(readLoginFailure(state, outcome)).toBe(true);
    expect(interpret({ state, outcome, toolVersion: 'claude-code', now: 0 })).toMatchObject({ exit: 'error', reason: 'login_expired' });
  });

  it('the assistant event\'s own error code is enough, whatever the text says', () => {
    const { state, outcome } = failedRun('something else entirely', { assistantError: 'authentication_failed' });
    expect(readLoginFailure(state, outcome)).toBe(true);
  });

  it('the words on stderr count too (a run that never produced a result)', () => {
    const state = newStreamState();
    expect(readLoginFailure(state, { stderr: 'Error: 401 Unauthorized: OAuth token revoked' })).toBe(true);
  });

  it.each([
    ['a failure that has nothing to do with the login', 'The model refused to continue.'],
    ['a bare 401 with no word about credentials (a page the agent fetched)', 'The page at /orders returned 401 rows'],
    ['a rate limit', "You've hit your session limit · resets 3pm"],
    ['an overloaded API', 'API Error: 529 overloaded_error'],
    ['a permission error', 'API Error: 403 permission_error: your organization does not have access'],
  ])('is NOT a login problem: %s', (_name, text) => {
    const { state, outcome } = failedRun(text);
    expect(readLoginFailure(state, outcome)).toBe(false);
    expect(interpret({ state, outcome, toolVersion: 'claude-code', now: 0 }).reason).toBeUndefined();
  });

  it('a SUCCESSFUL run whose summary mentions a 401 and a token is never read as a login problem (it is only asked of a failure)', () => {
    const state = newStreamState();
    readLine(state, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed the 401 on the token endpoint.', session_id: 's-1' }));
    const r = interpret({ state, outcome: { ...NO_OUTCOME, code: 0 }, toolVersion: 'claude-code', now: 0 });
    expect(r.exit).toBe('ok');
    expect(r.reason).toBeUndefined();
  });
});

describe('the wire (ticket #1520)', () => {
  const failed: AdapterResult = { exit: 'error', reason: 'login_expired', usage: null, summary: '', error: 'x', toolVersion: 't', sessionId: 'leaked-session' };

  it('carries the reason code on an error, and never a session id for a run that did not succeed (even if an adapter forgot)', () => {
    const body = toCompleteRequest('n', failed);
    expect(body.reason).toBe('login_expired');
    expect('session_id' in body).toBe(false);
  });

  it('a run that succeeded still sends its session id, and no reason', () => {
    const body = toCompleteRequest('n', { exit: 'ok', usage: null, summary: 's', toolVersion: 't', sessionId: 'good-session', reason: 'login_expired' });
    expect(body.session_id).toBe('good-session');
    expect('reason' in body).toBe(false); // a reason belongs to an error only
  });

  it('every non-ok exit drops the session id', () => {
    for (const exit of ['error', 'limit_reached', 'aborted', 'timeout'] as const) {
      expect('session_id' in toCompleteRequest('n', { exit, usage: null, summary: '', toolVersion: 't', sessionId: 'x' }), exit).toBe(false);
    }
  });

  it('applyLogin marks only the named tool, overrides its logged_in, and removes the problem when asked', () => {
    const tools = [
      { id: 'claude-code', installed: true, logged_in: true },
      { id: 'cursor', installed: true },
    ];
    const login = { state: 'needs_renewal' as const, command: 'claude /login', since: '2026-12-23T10:00:00.000Z' };
    const marked = applyLogin(tools, 'claude-code', login);
    expect(marked[0]).toEqual({ id: 'claude-code', installed: true, logged_in: false, login });
    expect(marked[1]).toEqual(tools[1]);
    expect(applyLogin(marked, 'claude-code', null)[0]).toEqual({ id: 'claude-code', installed: true, logged_in: false });
    expect(tools[0]).toEqual({ id: 'claude-code', installed: true, logged_in: true }); // the input is not touched
  });
});

describe('which settings a parent Claude Code session hands down (ticket #1520)', () => {
  it('removes every one of the listed parent-session variables and families, and leaves the rest of the environment alone', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/Users/x', HTTPS_PROXY: 'http://proxy.example.test:3128', API_TIMEOUT_MS: '600000', DISABLE_AUTOUPDATER: '1' };
    for (const name of PARENT_SESSION_ENV) base[name] = 'v';
    base.CLAUDE_CODE_HOST_SESSION_ID = 'h';
    base.CLAUDE_AGENT_SDK_VERSION = '1';
    const clean = withoutParentSession(base);
    expect(Object.keys(clean).sort()).toEqual(['API_TIMEOUT_MS', 'DISABLE_AUTOUPDATER', 'HOME', 'HTTPS_PROXY', 'PATH']);
    expect(removedParentSession(base)).toEqual(expect.arrayContaining(['CLAUDECODE', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_AGENT_SDK_VERSION']));
  });

  it('never touches what the customer chose for their own Runner', () => {
    for (const name of CUSTOMER_CLAUDE_ENV) {
      expect(isParentSessionVariable(name), name).toBe(false);
      expect(withoutParentSession({ [name]: 'mine' })[name], name).toBe('mine');
    }
  });

  it('the two lists never overlap, so a customer variable cannot be removed by a later edit to the other list', () => {
    expect(PARENT_SESSION_ENV.filter((n) => CUSTOMER_CLAUDE_ENV.includes(n))).toEqual([]);
  });

  it('the exact set the parent session exported on the machine this was built on is gone (the bare switch first)', () => {
    const exported = [
      'CLAUDECODE', 'CLAUDE_AGENT_SDK_MCP_NO_PREFIX', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_CHILD_SESSION',
      'CLAUDE_CODE_DESKTOP_APP_VERSION', 'CLAUDE_CODE_DISABLE_CRON', 'CLAUDE_CODE_DISABLE_TERMINAL_TITLE', 'CLAUDE_CODE_EAGER_FLUSH', 'CLAUDE_CODE_EMIT_STARTUP_TIMING',
      'CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES', 'CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL', 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING', 'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_HOST_SHORT_SCRATCHPAD', 'CLAUDE_CODE_HOST_SHORT_TEMP_DIRS', 'CLAUDE_CODE_MESSAGING_SOCKET',
      'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_ORGANIZATION_UUID', 'CLAUDE_CODE_REPORT_FINDINGS', 'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH', 'CLAUDE_CODE_SESSION_ATTENDED',
      'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS', 'CLAUDE_CODE_STARTUP_FAILURE_RESULTS', 'CLAUDE_CODE_TERMINAL_MCP_TOOLS',
      'CLAUDE_CODE_USER_EMAIL', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_PREVIEW_CLASSIFIER_FLOOR',
    ];
    const left = exported.filter((n) => !isParentSessionVariable(n));
    expect(left).toEqual([]);
  });
});

describe('the login test (probeLogin): one minimal call, and what it says', () => {
  const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'storyos-probe-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const adapter = (mode: string, extra: Record<string, string> = {}) =>
    new ClaudeCodeAdapter({ binary: FAKE, timeoutMs: 20_000, env: { ...process.env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RECORD: join(dir, 'rec.json'), ...extra } });

  it('works: ok. A revoked login: login_expired. A failure that is not the login: unknown, not "needs renewing"', async () => {
    const signal = new AbortController().signal;
    expect(await adapter('success').probeLogin(signal, { cwd: dir })).toEqual({ ok: true });
    expect(await adapter('revoked').probeLogin(signal, { cwd: dir })).toEqual({ ok: false, reason: 'login_expired' });
    expect(await adapter('crash').probeLogin(signal, { cwd: dir })).toMatchObject({ ok: false, reason: 'unknown' });
    // the CLI got as far as the plan's limit: the login works
    expect(await adapter('limit').probeLogin(signal, { cwd: dir })).toEqual({ ok: true });
  });

  it('is the cheapest call the CLI allows: no tools, no MCP, no settings, a one-line prompt, no credential, nothing of a parent session', async () => {
    await adapter('success', { CLAUDE_CODE_SIMPLE: '1', CLAUDECODE: '1', STORYOS_RUNNER_TOKEN: 'mn_run_should_not_be_here_0123456789', ANTHROPIC_API_KEY: 'sk-ant-nope' }).probeLogin(new AbortController().signal, { cwd: dir });
    const r = JSON.parse(readFileSync(join(dir, 'rec.json'), 'utf8')) as { argv: string[]; stdin: string; cwd: string; claudeEnv: Record<string, string>; runnerTokenInEnv: string | null; apiKeyInEnv: string | null };
    const flag = (n: string) => r.argv[r.argv.indexOf(n) + 1];
    expect(r.argv).toContain('-p');
    expect(flag('--tools')).toBe('');
    expect(r.argv).toContain('--strict-mcp-config');
    expect(r.argv).not.toContain('--mcp-config');
    expect(flag('--setting-sources')).toBe('');
    expect(r.argv).toContain('--no-session-persistence');
    expect(flag('--permission-mode')).toBe('dontAsk');
    expect(r.stdin).toBe('ok');
    expect(r.claudeEnv).not.toHaveProperty('CLAUDE_CODE_SIMPLE');
    expect(r.claudeEnv).not.toHaveProperty('CLAUDECODE');
    expect(r.runnerTokenInEnv).toBeNull();
    expect(r.apiKeyInEnv).toBeNull();
  });

  it('a stopped probe (the Runner is stopping) is not a verdict', async () => {
    const ctl = new AbortController();
    const p = adapter('hang').probeLogin(ctl.signal, { cwd: dir });
    setTimeout(() => ctl.abort(), 150);
    expect(await p).toMatchObject({ ok: false, reason: 'unknown' });
  });
});
