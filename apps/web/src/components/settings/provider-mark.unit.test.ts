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

  it('the logos still to come are exactly Slack, LinkedIn and monday.com: the list can shrink, never grow', () => {
    expect([...LOGO_PENDING].sort()).toEqual(['linkedin', 'monday', 'slack']);
    for (const id of LOGO_PENDING) expect(PROVIDER_BRAND[id], `${id} has a logo: take it off the pending list`).toBeUndefined();
  });

  it('only things that are not brands are neutral', () => {
    expect([...NEUTRAL_PROVIDERS].sort()).toEqual(['custom-api', 'delegate-agent', 'email']);
    for (const id of NEUTRAL_PROVIDERS) expect(PROVIDER_BRAND[id], id).toBeUndefined();
  });

  it('every logo points at a real vendored svg (a mask paints it in one colour, so a brand file may carry its own fills)', () => {
    for (const [id, brand] of Object.entries(PROVIDER_BRAND)) {
      const file = join(PUBLIC, `${brand!.slug}.svg`);
      expect(existsSync(file), `${id}: public/brand-icons/${brand!.slug}.svg`).toBe(true);
      const svg = readFileSync(file, 'utf8');
      expect(svg, `${id}: not an svg`).toContain('<svg');
      expect(svg, `${id}: runs script`).not.toMatch(/<script|onload=/i);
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

  it('Meta shows Facebook', () => {
    expect(PROVIDER_BRAND.meta?.slug).toBe('facebook');
  });

  it('the Shopify line says products, variants and collections, never orders', () => {
    const shopify = PROVIDER_PAGES.find((p) => p.id === 'shopify')!;
    expect(shopify.blurb).toBe('Products, variants and collections into a database');
    expect(shopify.blurb.toLowerCase()).not.toContain('order');
  });
});
