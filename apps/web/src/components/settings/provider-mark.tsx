import type { CSSProperties } from 'react';
import { BrandIcon } from '@/components/ui/icon-picker';
import { PROVIDER_ICONS } from '@/components/settings/provider-icons';
import { PROVIDER_PAGES, type ProviderPageId } from '@/lib/provider-pages';
import { cn } from '@/lib/utils';

/**
 * Ticket #1575 — every real tool wears its own logo, from the vendored brand set (apps/web/public/brand-icons).
 *
 * `slug` is the file in that folder. `color` is the brand's own colour on the light page; `dark` is the colour on the dark page and is
 * set only where the brand's colour would not read there. A brand whose mark is black or white (GitHub, X, Notion, OpenAI) has no
 * colour: the mark takes the row's ink, so it is black on light and white on dark without a second file.
 */
export interface ProviderBrand {
  slug: string;
  color?: string;
  dark?: string;
  /**
   * The logo is the brand's own multi-colour artwork, shown as an image and never painted one colour (a mask would flatten it).
   * The value is the file's extension in `public/brand-icons`. Slack, LinkedIn and monday.com.
   */
  image?: 'svg' | 'png';
}

export const PROVIDER_BRAND: Partial<Record<ProviderPageId, ProviderBrand>> = {
  github: { slug: 'github' },
  linear: { slug: 'linear', color: '#5E6AD2' },
  youtube: { slug: 'youtube', color: '#FF0000' },
  'google-calendar': { slug: 'googlecalendar', color: '#4285F4' },
  shopify: { slug: 'shopify', color: '#7AB55C' },
  stripe: { slug: 'stripe', color: '#635BFF', dark: '#8F89FF' },
  // Meta brings Facebook pages and Instagram accounts; one mark, Facebook's.
  meta: { slug: 'facebook', color: '#0866FF' },
  x: { slug: 'x-twitter' },
  slack: { slug: 'slack', image: 'svg' },
  linkedin: { slug: 'linkedin', image: 'png' },
  monday: { slug: 'monday', image: 'svg' },
  apify: { slug: 'apify', color: '#246DFF', dark: '#6C9CFF' },
  airtable: { slug: 'airtable', color: '#18BFFF' },
  clickup: { slug: 'clickup', color: '#7B68EE' },
  asana: { slug: 'asana', color: '#F06A6A' },
  trello: { slug: 'trello', color: '#0052CC', dark: '#579DFF' },
  notion: { slug: 'notion' },
  openai: { slug: 'openai' },
};

/** Not brands, so they keep a plain icon on purpose: a mail address, any API, handing work to an agent. */
export const NEUTRAL_PROVIDERS: ReadonlyArray<ProviderPageId> = ['email', 'custom-api', 'delegate-agent'];

/**
 * Real tools whose logo is not in the vendored set yet, so they keep a generic icon for now. Empty since ticket #1575 was finished;
 * a test pins it empty, so a new tool needs its logo (or a neutral icon) the day it is added.
 */
export const LOGO_PENDING: ReadonlyArray<ProviderPageId> = [];

/** Every provider page is in exactly one of the three lists above; a test fails for a tool added to none. */
export function providerMarkKind(id: ProviderPageId): 'brand' | 'neutral' | 'pending' | 'missing' {
  if (PROVIDER_BRAND[id]) return 'brand';
  if (NEUTRAL_PROVIDERS.includes(id)) return 'neutral';
  return LOGO_PENDING.includes(id) ? 'pending' : 'missing';
}

export const ALL_PROVIDER_IDS: ReadonlyArray<ProviderPageId> = PROVIDER_PAGES.map((p) => p.id);

export function ProviderMark({ id, className }: { id: ProviderPageId; className?: string }) {
  const brand = PROVIDER_BRAND[id];
  if (brand?.image) {
    // A tiny static brand file, drawn as a plain image: it keeps its own colours, which a CSS mask would flatten.
    return <img src={`/brand-icons/${brand.slug}.${brand.image}`} alt="" aria-hidden className={cn('shrink-0 object-contain', className)} />;
  }
  if (brand) {
    const style = brand.color
      ? ({ '--brand': brand.color, ...(brand.dark ? { '--brand-dark': brand.dark } : {}) } as CSSProperties)
      : undefined;
    return (
      <span className={cn('inline-flex shrink-0', brand.color && 'brand-mark')} style={style}>
        <BrandIcon slug={brand.slug} className={className} />
      </span>
    );
  }
  const Icon = PROVIDER_ICONS[id];
  return <Icon className={className} aria-hidden />;
}
