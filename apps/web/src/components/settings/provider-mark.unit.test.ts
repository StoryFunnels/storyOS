import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROVIDER_PAGES } from '@/lib/provider-pages';
import { ALL_PROVIDER_IDS, LOGO_PENDING, NEUTRAL_PROVIDERS, PROVIDER_BRAND, providerMarkKind } from './provider-mark';

/** Ticket #1575: every real tool wears its own logo; only things that are not brands keep a neutral icon, and a new tool must choose. */
const PUBLIC = fileURLToPath(new URL('../../../public/brand-icons', import.meta.url));

describe('provider logos (ticket #1575)', () => {
  it('every provider page has a logo or is named neutral on purpose: a tool added to neither fails here', () => {
    const missing = ALL_PROVIDER_IDS.filter((id) => providerMarkKind(id) === 'missing');
    expect(missing).toEqual([]);
  });

  it('no logo is still pending: a new tool brings its logo or a neutral icon', () => {
    expect([...LOGO_PENDING]).toEqual([]);
    for (const id of LOGO_PENDING) expect(PROVIDER_BRAND[id], `${id} has a logo: take it off the pending list`).toBeUndefined();
  });

  it('only things that are not brands are neutral', () => {
    expect([...NEUTRAL_PROVIDERS].sort()).toEqual(['custom-api', 'delegate-agent', 'email']);
    for (const id of NEUTRAL_PROVIDERS) expect(PROVIDER_BRAND[id], id).toBeUndefined();
  });

  it('every logo points at a real vendored svg (a mask paints it in one colour, so a brand file may carry its own fills)', () => {
    for (const [id, brand] of Object.entries(PROVIDER_BRAND)) {
      const ext = brand!.image ?? 'svg';
      const file = join(PUBLIC, `${brand!.slug}.${ext}`);
      expect(existsSync(file), `${id}: public/brand-icons/${brand!.slug}.${ext}`).toBe(true);
      if (ext === 'png') {
        expect(readFileSync(file).subarray(1, 4).toString('latin1'), `${id}: not a png`).toBe('PNG');
        continue;
      }
      const svg = readFileSync(file, 'utf8');
      expect(svg, `${id}: not an svg`).toContain('<svg');
      expect(svg, `${id}: runs script or pulls in another file`).not.toMatch(/<script|onload=|<image|href=/i);
    }
  });

  it('colours are plain hex; a dark colour only exists next to a light one; black and white marks carry no colour', () => {
    for (const [id, brand] of Object.entries(PROVIDER_BRAND)) {
      if (brand!.color) expect(brand!.color, id).toMatch(/^#[0-9A-F]{6}$/i);
      if (brand!.dark) {
        expect(brand!.dark, id).toMatch(/^#[0-9A-F]{6}$/i);
        expect(brand!.color, `${id}: a dark colour without a light one`).toBeDefined();
      }
    }
    for (const id of ['github', 'x', 'notion', 'openai'] as const) expect(PROVIDER_BRAND[id]?.color, id).toBeUndefined();
  });

  it('the multi-colour brands are images, never painted one colour; the single-colour ones are masks', () => {
    for (const id of ['slack', 'linkedin', 'monday'] as const) {
      expect(PROVIDER_BRAND[id]?.image, id).toBeDefined();
      expect(PROVIDER_BRAND[id]?.color, `${id}: an image has no colour to paint`).toBeUndefined();
    }
    expect(PROVIDER_BRAND.linkedin?.image).toBe('png');
    for (const id of ['github', 'x', 'notion', 'openai', 'stripe', 'trello'] as const) expect(PROVIDER_BRAND[id]?.image, id).toBeUndefined();
  });

  it('Meta shows Facebook', () => {
    expect(PROVIDER_BRAND.meta?.slug).toBe('facebook');
  });

  it('the Shopify line says products, variants and collections, never orders', () => {
    const shopify = PROVIDER_PAGES.find((p) => p.id === 'shopify')!;
    expect(shopify.blurb).toBe('Products, variants and collections into a database');
    expect(shopify.blurb.toLowerCase()).not.toContain('order');
  });
});
