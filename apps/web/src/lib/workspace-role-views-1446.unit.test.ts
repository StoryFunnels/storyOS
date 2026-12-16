import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceAdminViewSchema, workspaceGuestViewSchema, workspaceMemberViewSchema } from '@storyos/schemas';

/**
 * Ticket #1446 - the API answers a workspace in one of three ROLE VIEWS, not the row. The web must read only keys the role it reads
 * as is given. What stops it drifting is two facts this file holds, neither of them a list of file names:
 *  - every key `WorkspaceInfo` declares is a key some view really carries (a key the API never sends is a read that is always empty);
 *  - nothing in the web reads a key the views dropped (the integrations' state, the sample record ids), from anywhere.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));
const read = (p: string) => readFileSync(join(SRC, p), 'utf8');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** The `settings?: { ... }` keys declared on `WorkspaceInfo`, read from the source so the interface and this test cannot disagree. */
function declaredSettingsKeys(): string[] {
  const iface = read('lib/queries.ts').split('export interface WorkspaceInfo {')[1]!.split('\n}\n')[0]!;
  const block = iface.split('settings?: {')[1]!;
  return [...block.matchAll(/^\s{4}([a-z_]+)\??:/gm)].map((m) => m[1]!);
}

describe('WorkspaceInfo against the three views', () => {
  it('declares only settings keys that some role view carries', () => {
    const admin = Object.keys(workspaceAdminViewSchema.shape.settings.shape);
    const declared = declaredSettingsKeys();
    expect(declared.length).toBeGreaterThan(3);
    for (const key of declared) expect(admin, `WorkspaceInfo.settings.${key}`).toContain(key);
  });

  it('declares every key the member and guest views carry, so a role is never read through an `as never`', () => {
    const declared = declaredSettingsKeys();
    for (const shape of [workspaceMemberViewSchema.shape.settings.shape, workspaceGuestViewSchema.shape.settings.shape]) {
      for (const key of Object.keys(shape)) expect(declared, key).toContain(key);
    }
  });
});

describe('nothing in the web reads what the views dropped', () => {
  const files = sources(SRC);
  it('has source files to scan', () => expect(files.length).toBeGreaterThan(100));

  it('no read of the sample record ids (the views give the count) or of an integration blob off the workspace', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      // `sample_record_ids` and the integration blobs on the workspace object. Integration state has its own admin routes.
      if (/sample_record_ids/.test(text)) offenders.push(`${f}: sample_record_ids`);
      if (/workspace(?:Info)?(?:\.data)?\??\.settings\??\.(linear|github|slack|webhook_signing_secret)\b/.test(text)) offenders.push(`${f}: integration blob`);
    }
    expect(offenders).toEqual([]);
  });
});
