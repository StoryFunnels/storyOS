import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { postSignInDestination, inviteJoinPath } from '@/lib/invite-join';
import {
  NO_DEFAULT_LABEL,
  NO_DEFAULT_VALUE,
  defaultWorkspaceIdOf,
  defaultWorkspaceOptions,
  effectiveDefaultWorkspace,
  workspaceRowModel,
} from '@/lib/default-workspace';
import { DefaultWorkspaceSelectView } from '@/components/settings/default-workspace-select';
import { SET_DEFAULT_LABEL, WorkspaceRowBody } from '@/components/workspace-menu-row';

/** Ticket #1400 — a default workspace per person, stored on the server. Fake Pinewood data only. */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const GONE = '99999999-9999-4999-8999-999999999999';
const TOKEN = 'abcdefghijklmnopqrstuvwxyz012345';
const WORKSPACES = [
  { id: A, name: 'Pinewood Studio' },
  { id: B, name: 'Pinewood Labs' },
  { id: C, name: 'Pinewood Press' },
];
const IDS = WORKSPACES.map((w) => w.id);

describe('postSignInDestination: invite, then default, then first', () => {
  it('a held invite beats a default and the first workspace', () => {
    expect(postSignInDestination({ workspaceIds: IDS, held: TOKEN, defaultWorkspaceId: B })).toBe(inviteJoinPath(TOKEN));
  });
  it('a held invite wins with no workspaces at all', () => {
    expect(postSignInDestination({ workspaceIds: [], held: TOKEN })).toBe(inviteJoinPath(TOKEN));
  });
  // A returnTo link is decided in app/page.tsx before any list is read, as before #1400: it must stay ahead of the default.
  it('the entry route sends a returnTo link before it looks at the default', () => {
    const home = readFileSync(fileURLToPath(new URL('../app/page.tsx', import.meta.url)), 'utf8');
    const returnToAt = home.indexOf('router.replace(returnTo.current)');
    const defaultAt = home.indexOf('defaultWorkspaceId:');
    expect(returnToAt).toBeGreaterThan(-1);
    expect(defaultAt).toBeGreaterThan(returnToAt);
  });
  it('the default (a member workspace) beats the first workspace', () => {
    expect(postSignInDestination({ workspaceIds: IDS, held: null, defaultWorkspaceId: C })).toBe(`/w/${C}`);
  });
  it('a stale default (not in the list) falls back to the first workspace', () => {
    expect(postSignInDestination({ workspaceIds: IDS, held: null, defaultWorkspaceId: GONE })).toBe(`/w/${A}`);
  });
  it('a null or absent default falls back to the first workspace', () => {
    expect(postSignInDestination({ workspaceIds: IDS, held: null, defaultWorkspaceId: null })).toBe(`/w/${A}`);
    expect(postSignInDestination({ workspaceIds: IDS, held: null })).toBe(`/w/${A}`);
  });
  it('no workspaces and no default: create one', () => {
    expect(postSignInDestination({ workspaceIds: [], held: null })).toBe('/new-workspace');
    expect(postSignInDestination({ workspaceIds: [], held: null, defaultWorkspaceId: A })).toBe('/new-workspace');
  });
});

describe('the default as the server states it', () => {
  it('reads a uuid, and treats null, absent, empty and non-strings as no default', () => {
    expect(defaultWorkspaceIdOf({ default_workspace_id: B })).toBe(B);
    expect(defaultWorkspaceIdOf({ default_workspace_id: null })).toBeNull();
    expect(defaultWorkspaceIdOf({})).toBeNull(); // an API older than this feature
    expect(defaultWorkspaceIdOf(undefined)).toBeNull();
    expect(defaultWorkspaceIdOf({ default_workspace_id: '' })).toBeNull();
    expect(defaultWorkspaceIdOf({ default_workspace_id: 5 as unknown as string })).toBeNull();
  });
  it('a stale id is no default; a member id is kept', () => {
    expect(effectiveDefaultWorkspace(GONE, IDS)).toBeNull();
    expect(effectiveDefaultWorkspace(B, IDS)).toBe(B);
    expect(effectiveDefaultWorkspace(null, IDS)).toBeNull();
  });
});

describe('the switcher rows', () => {
  it('the default row carries the Default tag and offers no Set as default; the others offer it', () => {
    expect(workspaceRowModel(B, A, B)).toEqual({ isDefault: true, isCurrent: false, canSetDefault: false });
    expect(workspaceRowModel(A, A, B)).toEqual({ isDefault: false, isCurrent: true, canSetDefault: true });
    expect(workspaceRowModel(C, A, null).canSetDefault).toBe(true);
  });
  it('draws the tag only on the default row', () => {
    const tagged = renderToStaticMarkup(createElement(WorkspaceRowBody, { name: 'Pinewood Labs', isCurrent: false, isDefault: true }));
    const plain = renderToStaticMarkup(createElement(WorkspaceRowBody, { name: 'Pinewood Studio', isCurrent: true, isDefault: false }));
    expect(tagged).toContain('Pinewood Labs');
    expect(tagged).toContain('>Default<');
    expect(plain).not.toContain('>Default<');
    expect(plain).toContain('Current workspace');
  });
  it('names the action Set as default, and a stale id marks no row', () => {
    expect(SET_DEFAULT_LABEL).toBe('Set as default');
    const eff = effectiveDefaultWorkspace(GONE, IDS);
    expect(WORKSPACES.some((w) => workspaceRowModel(w.id, A, eff).isDefault)).toBe(false);
  });
});

describe('the Preferences select', () => {
  const render = (defaultId: string | null) =>
    renderToStaticMarkup(createElement(DefaultWorkspaceSelectView, { workspaces: WORKSPACES, defaultId, onChange: () => {} }));
  it('lists None first, then every workspace', () => {
    expect(defaultWorkspaceOptions(WORKSPACES).map((o) => o.label)).toEqual([NO_DEFAULT_LABEL, 'Pinewood Studio', 'Pinewood Labs', 'Pinewood Press']);
    expect(defaultWorkspaceOptions(WORKSPACES)[0]?.value).toBe(NO_DEFAULT_VALUE);
  });
  it('shows the chosen workspace as selected', () => {
    expect(render(B)).toContain('Pinewood Labs');
    expect(render(B)).not.toContain(NO_DEFAULT_LABEL);
  });
  it('shows None when there is no default, the field is absent, or the id is stale', () => {
    expect(render(null)).toContain(NO_DEFAULT_LABEL);
    expect(render(defaultWorkspaceIdOf({}))).toContain(NO_DEFAULT_LABEL);
    expect(render(GONE)).toContain(NO_DEFAULT_LABEL);
  });
  it('is the labelled control the Preferences row hosts', () => {
    expect(render(null)).toContain('aria-label="Default workspace"');
  });
  // Vera's polish note: before /me answered the box said "None (first workspace)", which reads as the person having no default.
  it('while the saved value is loading it says Loading and is disabled, never None', () => {
    const html = renderToStaticMarkup(createElement(DefaultWorkspaceSelectView, { workspaces: WORKSPACES, defaultId: null, status: 'loading', onChange: () => {} }));
    expect(html).toContain('Loading…');
    expect(html).not.toContain(NO_DEFAULT_LABEL);
    expect(html).toMatch(/disabled/);
    expect(html).toContain('aria-label="Default workspace"');
  });
  it('when the saved value could not be read it says so, disabled, never None', () => {
    const html = renderToStaticMarkup(createElement(DefaultWorkspaceSelectView, { workspaces: WORKSPACES, defaultId: null, status: 'unavailable', onChange: () => {} }));
    expect(html).toContain("Couldn&#x27;t load");
    expect(html).not.toContain(NO_DEFAULT_LABEL);
    expect(html).toMatch(/disabled/);
  });
  it('an answered /me with no default still reads None (an absent field is an answer)', () => {
    expect(render(defaultWorkspaceIdOf({}))).toContain(NO_DEFAULT_LABEL);
  });
  it('the connected select shows Loading while either query is loading', () => {
    const src = readFileSync(fileURLToPath(new URL('../components/settings/default-workspace-select.tsx', import.meta.url)), 'utf8');
    expect(src).toMatch(/workspaces\.isLoading \|\| defaults\.isLoading \? 'loading'/);
  });
});

describe('where it lives', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  it('is never kept in the browser: the hook module touches no localStorage or sessionStorage', () => {
    expect(read('./default-workspace.ts')).not.toMatch(/localStorage|sessionStorage/);
  });
  it('the switcher and the select go through the same two hooks', () => {
    const sidebar = read('../components/sidebar.tsx');
    const select = read('../components/settings/default-workspace-select.tsx');
    for (const src of [sidebar, select]) {
      expect(src).toContain('useDefaultWorkspace()');
      expect(src).toContain('useSetDefaultWorkspace()');
    }
  });
  it('the root page reads the default and sends it through postSignInDestination', () => {
    const page = read('../app/page.tsx');
    expect(page).toContain('useDefaultWorkspace(');
    expect(page).toContain('defaultWorkspaceId');
  });
});
