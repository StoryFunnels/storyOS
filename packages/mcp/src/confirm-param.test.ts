import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerTools } from './tools.js';
import type { Ctx, EffectiveScope } from './client.js';

/**
 * ticket #1419 - `confirm` was a string on delete_database / delete_space / delete_source / delete_webhook and a boolean on
 * delete_document / delete_automation / delete_skill / uninstall_pack, and the wrong-type error did not say what was expected.
 * Ruling: `confirm` is a BOOLEAN on every tool that takes one; the string "true" is still accepted so a client that stringifies
 * arguments keeps working; a wrong value says what is expected.
 *
 * The list is derived from the LIVE registry, so a new tool that takes `confirm` is covered the moment it exists. A hand-typed list
 * would pass for exactly the names it forgot.
 */
const ctx = { client: {} as never, baseUrl: 'http://t', token: 't' } as Ctx;
const ADMIN: EffectiveScope = { scope: 'admin', allowRunButton: true };

const schemas = new Map<string, z.ZodObject<z.ZodRawShape>>();
registerTools(
  {
    registerTool: (n: string, c: { inputSchema?: unknown }) => {
      if (c.inputSchema && '_zod' in (c.inputSchema as object)) schemas.set(n, c.inputSchema as never);
    },
  } as never,
  ctx,
  { ...ADMIN, internal: true },
);

const takesConfirm = [...schemas]
  .filter(([, s]) => 'confirm' in s.shape)
  .map(([n]) => n)
  .sort();

/** Every param other than confirm that the tool requires, filled with a string so only `confirm` is under test. */
function args(tool: string, confirm: unknown): Record<string, unknown> {
  const s = schemas.get(tool)!;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s.shape)) {
    if (k === 'confirm') continue;
    if (!(v as z.ZodType).safeParse(undefined).success) out[k] = 'x';
  }
  return { ...out, confirm };
}

describe('ticket #1419 - confirm is a boolean on every tool that takes one', () => {
  it('finds the tools from the registry (and at least the eight that started this)', () => {
    for (const n of ['delete_database', 'delete_space', 'delete_source', 'delete_webhook', 'delete_document', 'delete_automation', 'delete_skill', 'uninstall_pack']) {
      expect(takesConfirm, `${n} takes confirm`).toContain(n);
    }
  });

  it.each(takesConfirm)('%s declares confirm as a boolean in its schema', (tool) => {
    const json = z.toJSONSchema(schemas.get(tool)!, { io: 'input', unrepresentable: 'any' }) as { properties: Record<string, { type?: string }> };
    expect(json.properties.confirm?.type).toBe('boolean');
  });

  it.each(takesConfirm)('%s accepts true, "true" and "false" (as a boolean)', (tool) => {
    const s = schemas.get(tool)!;
    expect(s.safeParse(args(tool, true))).toMatchObject({ success: true, data: { confirm: true } });
    expect(s.safeParse(args(tool, 'true'))).toMatchObject({ success: true, data: { confirm: true } });
    expect(s.safeParse(args(tool, 'false'))).toMatchObject({ success: true, data: { confirm: false } });
  });

  it.each(takesConfirm)('%s refuses a wrong value and says what is expected', (tool) => {
    const s = schemas.get(tool)!;
    for (const wrong of ['yes', 'Pinewood Kitchen', 1, {}]) {
      const r = s.safeParse(args(tool, wrong));
      expect(r.success, `${JSON.stringify(wrong)} must be refused`).toBe(false);
      const msg = r.error!.issues.map((i) => i.message).join(' | ');
      expect(msg).toMatch(/boolean/i);
      expect(msg).toMatch(/true/);
      expect(msg).not.toMatch(/expected string/i);
    }
  });
});
