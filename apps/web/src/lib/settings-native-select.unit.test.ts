import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MenuSelect } from '@/components/ui/menu-select';
import { INTERVAL_OPTIONS } from '@/lib/linear-mirror';
import {
  CODE_FONT_OPTIONS,
  CODE_THEME_OPTIONS,
  MERGE_STRATEGY_OPTIONS,
  blankFirstOptions,
  linearIntervalOptions,
} from '@/lib/settings-menu-options';

/**
 * Ticket #1348 — the last native selects in Settings (GitHub x3, Linear, Shopify, YouTube, Webhooks) became the shared MenuSelect. The
 * ruling (Ievgen on #1191): no native select in Settings, because its popup ignores the theme and opens light in dark mode.
 *
 * The guard is scoped to the thing it claims, as sort-row-menu.unit.test.ts is: the tree the ticket counted (every non-test .tsx under
 * app/w/[ws]/settings and components/settings, plus the account menu), found by walking it, with a check that the walk really found it.
 * A native select drawn through a wrapper (ui/select-field's SelectField) has no `<select` in the page; those are held by
 * NATIVE_SELECTS_STILL_IN_SETTINGS in settings-parity.unit.test.ts, which can only go down.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = 'app/w/[ws]/settings';

function tsxUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) tsxUnder(full, out);
    else if (name.endsWith('.tsx') && !name.includes('.test.')) out.push(full);
  }
  return out;
}

const files = [...tsxUnder(join(SRC, SETTINGS)), ...tsxUnder(join(SRC, 'components/settings')), join(SRC, 'components/account-menu.tsx')].map((f) => relative(SRC, f));
const read = (f: string) => readFileSync(join(SRC, f), 'utf8');

describe('no native <select> in Settings (#1348)', () => {
  it('walked the tree the ticket counted', () => {
    expect(files.length).toBeGreaterThan(40);
    for (const f of ['github', 'linear', 'shopify', 'youtube'].map((p) => `${SETTINGS}/integrations/${p}/page.tsx`).concat(`${SETTINGS}/webhooks/page.tsx`)) {
      expect(files).toContain(f);
    }
    expect(files.some((f) => f.startsWith('components/settings/'))).toBe(true);
  });

  it('no settings page or settings component draws a <select> or an <option>', () => {
    expect(files.filter((f) => /<select[\s>]|<option[\s>]/.test(read(f)))).toEqual([]);
  });
});

/** The `<MenuSelect … />` element carrying `label="…"` in a file, as source text. */
function menuSelect(file: string, label: string): string {
  const found = read(file)
    .split('<MenuSelect')
    .slice(1)
    .map((s) => s.slice(0, s.indexOf('/>')))
    .filter((s) => s.includes(`label="${label}"`));
  expect(found, `${file}: one MenuSelect labelled ${label}`).toHaveLength(1);
  return found[0]!;
}

describe('each replaced select is a MenuSelect fed the list it offered', () => {
  const gh = `${SETTINGS}/integrations/github/page.tsx`;
  it.each([
    [gh, 'Default merge strategy', 'options={MERGE_STRATEGY_OPTIONS}', 'default_merge_strategy: v as'],
    [gh, 'Code theme', 'options={CODE_THEME_OPTIONS}', 'code_theme: v as'],
    [gh, 'Code font', 'options={CODE_FONT_OPTIONS}', 'code_font: v as'],
    [`${SETTINGS}/integrations/linear/page.tsx`, 'How often', 'options={linearIntervalOptions(interval)}', 'interval_minutes: Number(v)'],
    [`${SETTINGS}/integrations/shopify/page.tsx`, 'Space', "options={blankFirstOptions('Choose space', spaces.data ?? [])}", 'onChange={setSpaceId}'],
    [`${SETTINGS}/integrations/youtube/page.tsx`, 'Space', "options={blankFirstOptions('Choose space', spaces.data ?? [])}", 'onChange={setSpaceId}'],
    [`${SETTINGS}/webhooks/page.tsx`, 'Database', "options={blankFirstOptions('All databases', databases)}", 'onChange={setDatabaseId}'],
  ])('%s: %s', (file, label, options, handler) => {
    const el = menuSelect(file, label);
    expect(el).toContain(options);
    expect(el).toContain(handler);
  });

  it('Linear keeps the native select\'s disabled state: no key saved, or a save in flight', () => {
    expect(menuSelect(`${SETTINGS}/integrations/linear/page.tsx`, 'How often')).toContain('disabled={!cfg?.has_key || saveConfig.isPending}');
  });

  it('the space pickers still refuse Create while the blank row is the pick', () => {
    expect(read(`${SETTINGS}/integrations/shopify/page.tsx`)).toContain('disabled={!spaceId || createCatalogue.isPending}');
    expect(read(`${SETTINGS}/integrations/youtube/page.tsx`)).toContain('disabled={!spaceId ||');
  });
});

describe('the option lists are exactly what the native selects offered (#1348)', () => {
  const pairs = (opts: Array<{ value: string; label: unknown; disabled?: boolean }>) => opts.map((o) => [o.value, o.label, Boolean(o.disabled)]);

  it('GitHub: merge strategy, code theme, code font, in the same order, none disabled', () => {
    expect(pairs(MERGE_STRATEGY_OPTIONS)).toEqual([
      ['squash', 'Squash and merge', false],
      ['merge', 'Create a merge commit', false],
      ['rebase', 'Rebase and merge', false],
    ]);
    expect(pairs(CODE_THEME_OPTIONS)).toEqual([
      ['auto', 'Match system', false],
      ['light', 'Light', false],
      ['dark', 'Dark', false],
    ]);
    expect(pairs(CODE_FONT_OPTIONS)).toEqual([
      ['mono', 'Monospace', false],
      ['mono_lig', 'Monospace (ligatures)', false],
      ['system', 'System font', false],
    ]);
  });

  it('Linear: the presets as strings of minutes, and nothing else when the saved value is a preset', () => {
    expect(pairs(linearIntervalOptions(60))).toEqual(INTERVAL_OPTIONS.map((o) => [String(o.minutes), o.label, false]));
  });

  it('Linear: an odd saved interval is offered too, in order, so it is never silently replaced', () => {
    const opts = linearIntervalOptions(90);
    expect(opts).toHaveLength(INTERVAL_OPTIONS.length + 1);
    expect(opts.find((o) => o.value === '90')?.label).toBe('Every 90 minutes (saved)');
    const minutes = opts.map((o) => Number(o.value));
    expect(minutes).toEqual([...minutes].sort((a, b) => a - b));
  });

  it('the blank first row stays a real, selectable choice (as the native <option value=""> was), then one row per item', () => {
    const items = [
      { id: 's1', name: 'Marketing' },
      { id: 's2', name: 'Ops' },
    ];
    expect(pairs(blankFirstOptions('Choose space', items))).toEqual([
      ['', 'Choose space', false],
      ['s1', 'Marketing', false],
      ['s2', 'Ops', false],
    ]);
    expect(pairs(blankFirstOptions('All databases', []))).toEqual([['', 'All databases', false]]);
  });

  it('the closed trigger names the blank row while nothing is picked, and the disabled Linear menu cannot open', () => {
    const blank = renderToStaticMarkup(createElement(MenuSelect, { label: 'Database', value: '', onChange: () => {}, options: blankFirstOptions('All databases', [{ id: 'd1', name: 'Tasks' }]) }));
    expect(blank).toContain('All databases');
    expect(blank).toContain('aria-label="Database"');
    const off = renderToStaticMarkup(createElement(MenuSelect, { label: 'How often', value: '60', onChange: () => {}, options: linearIntervalOptions(60), disabled: true }));
    expect(off).toMatch(/<button[^>]*disabled=""/);
  });
});
