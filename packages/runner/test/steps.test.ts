// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { newStreamState, readLine, stepOf } from '../src/adapters/claude-code/events.js';
import type { StepEvent } from '../src/adapters/types.js';
import { RunnerApiError } from '../src/protocol/client.js';
import type { StepsRequest } from '../src/protocol/types.js';
import { StepReporter } from '../src/step-reporter.js';

/**
 * Ticket #1497 — what the Runner reports of a run: a verb and a target id, and nothing else. The events below are in the shape
 * `claude -p --output-format stream-json --verbose` emits (an assistant message whose content holds `thinking`, `text` and `tool_use`
 * blocks); see test/fixtures/fake-claude.mjs for where the shape was checked and where it was not.
 */
const RECORD = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
const DB = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const DOC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const assistant = (...blocks: unknown[]) => JSON.stringify({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', model: 'claude-fake', content: blocks } });
const toolUse = (name: string, input: unknown) => ({ type: 'tool_use', id: 'toolu_x', name, input });

function stepsFrom(...lines: string[]): StepEvent[] {
  const out: StepEvent[] = [];
  const state = newStreamState();
  for (const l of lines) readLine(state, l, (s) => out.push(s));
  return out;
}

describe('what a tool use becomes', () => {
  it('a StoryOS tool is its name, and the record/document/database it names by id', () => {
    expect(stepOf('mcp__storyos__get_record', { workspace: 'w', database: DB, record: RECORD })).toEqual({ tool: 'get_record', target: { kind: 'record', id: RECORD } });
    expect(stepOf('mcp__storyos__get_document', { workspace: 'w', space: 'Sales', document: DOC.toUpperCase() })).toEqual({ tool: 'get_document', target: { kind: 'document', id: DOC } });
    expect(stepOf('mcp__storyos__describe_database', { workspace: 'w', database: DB })).toEqual({ tool: 'describe_database', target: { kind: 'database', id: DB } });
  });

  it('a record or database addressed by number or name gives the verb and NO target (a name is text a person chose)', () => {
    expect(stepOf('mcp__storyos__get_record', { workspace: 'w', database: 'issues', record: '12' })).toEqual({ tool: 'get_record' });
    expect(stepOf('mcp__storyos__search', { workspace: 'w', query: 'acme renewal' })).toEqual({ tool: 'search' });
  });

  it('a built-in tool is a fixed key with no target, and an unknown or foreign tool is `other`', () => {
    expect(stepOf('Bash', { command: 'cat ~/.ssh/id_rsa' })).toEqual({ tool: 'native_bash' });
    expect(stepOf('Read', { file_path: '/etc/passwd', record: RECORD })).toEqual({ tool: 'native_read' });
    expect(stepOf('WebFetch', { url: 'https://example.com/secret' })).toEqual({ tool: 'native_web_fetch' });
    expect(stepOf('mcp__someone_else__do_thing', { record: RECORD })).toEqual({ tool: 'other' });
    expect(stepOf('SomethingNewInTheCli', {})).toEqual({ tool: 'other' });
  });

  it('garbage input never throws', () => {
    expect(stepOf('mcp__storyos__get_record', null)).toEqual({ tool: 'get_record' });
    expect(stepOf('mcp__storyos__get_record', 'a string')).toEqual({ tool: 'get_record' });
    expect(stepOf('mcp__storyos__get_record', { record: 12, database: { id: DB } })).toEqual({ tool: 'get_record' });
  });
});

describe('reading the stream', () => {
  it('one step per tool_use, in order; thinking, text, tool results and tool inputs never appear', () => {
    const steps = stepsFrom(
      assistant({ type: 'thinking', thinking: 'REASONING-NEVER' }, toolUse('mcp__storyos__get_record', { database: DB, record: RECORD })),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'FILE-CONTENTS-NEVER' }] } }),
      assistant({ type: 'text', text: 'TEXT-NEVER' }),
      assistant(toolUse('mcp__storyos__search', { query: 'SEARCH-NEVER' })),
      assistant(toolUse('Bash', { command: 'COMMAND-NEVER' })),
      'this line is not json',
    );
    expect(steps).toEqual([{ tool: 'get_record', target: { kind: 'record', id: RECORD } }, { tool: 'search' }, { tool: 'native_bash' }]);
    const wire = JSON.stringify(steps);
    for (const never of ['REASONING-NEVER', 'FILE-CONTENTS-NEVER', 'TEXT-NEVER', 'SEARCH-NEVER', 'COMMAND-NEVER']) expect(wire).not.toContain(never);
  });

  it('a listener that throws cannot break the reading of the stream', () => {
    const state = newStreamState();
    readLine(state, assistant(toolUse('mcp__storyos__get_record', {})), () => {
      throw new Error('boom');
    });
    expect(state.toolCalls).toEqual(['mcp__storyos__get_record']);
  });

  it('with no listener nothing changes (an older caller)', () => {
    const state = newStreamState();
    readLine(state, assistant(toolUse('mcp__storyos__get_record', {})));
    expect(state.toolCalls).toEqual(['mcp__storyos__get_record']);
  });
});

describe('the reporter: a courtesy that cannot hurt the run', () => {
  const step = (tool: string): StepEvent => ({ tool });
  const make = (post: (b: StepsRequest, s: AbortSignal) => Promise<{ accepted: number; duplicate: number; dropped: number; capped: boolean }>, extra: Record<string, unknown> = {}) =>
    new StepReporter({ nonce: 'n1', post, batchDelayMs: 5, requestTimeoutMs: 100, finishTimeoutMs: 150, ...extra });

  it('steps leave in order, numbered from 1, in batches, with the nonce', async () => {
    const bodies: StepsRequest[] = [];
    const r = make(async (b) => (bodies.push(b), { accepted: b.steps.length, duplicate: 0, dropped: 0, capped: false }), { maxBatch: 2 });
    for (const t of ['a', 'b', 'c', 'd', 'e']) r.push(step(t));
    await r.finish();
    expect(bodies.every((b) => b.nonce === 'n1')).toBe(true);
    expect(bodies.flatMap((b) => b.steps.map((s) => [s.seq, s.tool]))).toEqual([[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd'], [5, 'e']]);
    expect(Math.max(...bodies.map((b) => b.steps.length))).toBeLessThanOrEqual(2);
    expect(r.sent).toBe(5);
  });

  it('keys beyond the allow-list never reach the wire, even if a caller hands them in', async () => {
    const bodies: StepsRequest[] = [];
    const r = make(async (b) => (bodies.push(b), { accepted: 1, duplicate: 0, dropped: 0, capped: false }));
    r.push({ tool: 'get_record', target: { kind: 'record', id: RECORD }, reasoning: 'REASONING-NEVER', input: { query: 'SEARCH-NEVER' } } as unknown as StepEvent);
    await r.finish();
    expect(JSON.stringify(bodies)).not.toMatch(/NEVER/);
    expect(bodies[0]!.steps[0]).toEqual({ seq: 1, tool: 'get_record', target: { kind: 'record', id: RECORD } });
  });

  it('the queue is bounded: past the limit the newest are dropped and counted, and nothing throws', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const bodies: StepsRequest[] = [];
    const r = make(async (b) => (await gate, bodies.push(b), { accepted: b.steps.length, duplicate: 0, dropped: 0, capped: false }), { maxQueued: 3, maxBatch: 1, finishTimeoutMs: 1_000 });
    for (let i = 0; i < 10; i++) r.push(step(`t${i}`));
    release();
    await r.finish();
    expect(r.dropped).toBe(7);
    expect(bodies.flatMap((b) => b.steps.map((s) => s.tool))).toEqual(['t0', 't1', 't2']);
  });

  it('a failing post is swallowed; after repeated failures it stops asking; finish still resolves', async () => {
    let calls = 0;
    const gaveUp: string[] = [];
    const r = make(async () => {
      calls++;
      throw new Error('network down');
    }, { maxBatch: 1, onGaveUp: (w: string) => gaveUp.push(w) });
    for (let i = 0; i < 8; i++) r.push(step('x'));
    await r.finish();
    expect(calls).toBeLessThanOrEqual(3);
    expect(gaveUp).toEqual(['the server could not be reached']);
    r.push(step('after')); // and a push after giving up is a no-op, not a throw
  });

  it('a server that does not have the endpoint (404) or says the lease is lost (409) stops it at once', async () => {
    for (const status of [404, 409]) {
      let calls = 0;
      const r = make(async () => {
        calls++;
        throw new RunnerApiError(status, 'x', 'x');
      }, { maxBatch: 1 });
      for (let i = 0; i < 5; i++) r.push(step('x'));
      await r.finish();
      expect(calls, `status ${status}`).toBe(1);
    }
  });

  it('a post that never answers cannot hold the run: finish returns within its own limit', async () => {
    const r = make(() => new Promise(() => undefined));
    r.push(step('x'));
    const t0 = Date.now();
    await r.finish();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a request that hangs is cut by its own timeout, so the steps after it still go out during the run', async () => {
    const bodies: StepsRequest[] = [];
    let calls = 0;
    const r = make(
      (b, signal) => {
        calls++;
        if (calls === 1) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timed out'))));
        bodies.push(b);
        return Promise.resolve({ accepted: b.steps.length, duplicate: 0, dropped: 0, capped: false });
      },
      { requestTimeoutMs: 40, finishTimeoutMs: 1_000, maxBatch: 1 },
    );
    r.push(step('first'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    r.push(step('second'));
    await new Promise((resolve) => setTimeout(resolve, 400)); // still running: nothing has called finish()
    expect(bodies.flatMap((b) => b.steps.map((s) => s.tool))).toEqual(['second']);
    await r.finish();
  });
});
