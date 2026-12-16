import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
const layoutFile = read('app/w/[ws]/settings/layout.tsx');
// Ticket #1427: the column's classes moved from the layout into `SettingsColumn` (one place still) so the access matrix can use the full width.
const layout = read('components/settings/settings-column.tsx');
const chrome = read('components/settings/settings-chrome.tsx');

function pages(dir = join(SRC, 'app/w/[ws]/settings')): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? pages(p) : p.endsWith('page.tsx') ? [p] : [];
  });
}

describe('the Settings page column lives in one place (#1186, Dara: left-aligned, 720, 28px gutter, title 10px higher)', () => {
  it('is a layout over every settings route, with a 28px gutter, 22px top and a 644px content column (ticket #1408)', () => {
    expect(layoutFile).toContain('<SettingsColumn>');
    const cls = layout;
    expect(cls).toContain('sm:px-7'); // 28px
    expect(cls).toContain('sm:pt-[22px]'); // title top = pane top + 22 = 31px in a 1270px window
    expect(cls).toContain('max-w-[644px]'); // what the prototype draws at 1270
    expect(cls).toContain('min-[1366px]:max-w-[720px]'); // its rule is max-width 720 where the pane has room (Otto, ticket #1408)
    expect(cls).toContain('box-content'); // the width is the CONTENT width, the gutter sits outside it
  });

  it('is left-aligned: the column never centres itself', () => {
    expect(layout.match(/className=\{cn\('([^']+)'/)![1]).not.toMatch(/\bmx-auto\b/);
  });

  it('takes centring, padding and width from the page roots, so no page has to change to get the column', () => {
    const cls = layout;
    for (const rule of ['[&>*]:mx-0!', '[&>*]:max-w-none!', '[&>*]:p-0!']) expect(cls).toContain(rule);
  });

  it('the page title is 18px / 700 (the shared header)', () => {
    expect(chrome).toMatch(/<h1 className="text-lg font-bold /);
  });
});

describe('a switch is never stretched (#1186 send-back: 328 x 20 at 390px)', () => {
  it('the shared row never flexes a switch: its buttons-that-stretch rule excludes role=switch', () => {
    expect(chrome).toContain('[&>button:not([role=switch])]:flex-1');
    expect(chrome).not.toMatch(/\[&>button\]:flex-1/);
  });

  it('every Switch on a Settings page that sits in a SettingsRow says its controls stay inline', () => {
    for (const file of pages()) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('<Switch')) continue;
      const rowStart = src.lastIndexOf('<SettingsRow', src.indexOf('<Switch'));
      if (rowStart < 0) continue; // a switch outside the shared row lays itself out
      // The row's own props come before its children, so everything up to the Switch holds them.
      expect(src.slice(rowStart, src.indexOf('<Switch')), file).toContain('inlineControls');
    }
  });
});

describe('no Settings page root sets its own column (ticket #1137, Dara: the Runners page sat at x=445, every other page at x=313)', () => {
  // The layout takes centring, width and padding from each page's root, so a root either says nothing about the column or says
  // the one standard string the layout is known to override. Anything else (the Runners page had its own `max-w-[720px]`) is a root
  // that can escape the column, and nothing fails to compile when it does.
  const STANDARD = /^mx-auto (flex )?max-w-3xl (flex-col gap-\[18px\] )?p-4 sm:p-8$/;
  const ROOT = /return \(\s*(?:\/\/[^\n]*\n\s*)*<(?:div|section|main)\s+(?:data-testid="[^"]*"\s+)?className="([^"]*)"/g;
  const OWN = /\bmx-auto\b|\bmax-w-/;
  it('every page root is free of column classes or exactly the standard string', () => {
    for (const file of pages()) {
      for (const m of readFileSync(file, 'utf8').matchAll(ROOT)) {
        const cls = m[1]!;
        if (!OWN.test(cls)) continue;
        expect(cls, file).toMatch(STANDARD);
      }
    }
  });
  it('the Runners page root sets no centring or width at all', () => {
    const roots = [...read('app/w/[ws]/settings/runners/page.tsx').matchAll(ROOT)].map((m) => m[1]!);
    expect(roots.length).toBeGreaterThan(0);
    for (const cls of roots) expect(cls).not.toMatch(OWN);
  });
});

describe('the primary action of a Settings page leads with the + glyph (ticket #1408)', () => {
  const read = (p: string) => readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), p), 'utf8');
  it.each([
    ['app/w/[ws]/settings/members/page.tsx', 'Invite'],
    ['app/w/[ws]/settings/api/page.tsx', 'New token'],
    ['app/w/[ws]/settings/webhooks/page.tsx', 'Add webhook'],
  ])('%s: the "%s" button draws a Plus before its label', (file, label) => {
    expect(read(file)).toMatch(new RegExp(`<Plus className="h-\\[13px\\] w-\\[13px\\]" aria-hidden />\\s*${label}\\s*</Button>`));
  });
});
