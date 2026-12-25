import { BrandIcon } from '@/components/ui/icon-picker';
import { PROVIDER_ICONS } from '@/components/settings/provider-icons';
import type { ProviderPageId } from '@/lib/provider-pages';

/**
 * The tools people move in from (Linear, Airtable, ClickUp, Notion, Asana) wear their own logo, from the vendored brand set (apps/web/public/brand-icons),
 * in the row's ink colour like every other mark. Every other provider keeps its generic icon.
 */
export const PROVIDER_BRAND: Partial<Record<ProviderPageId, string>> = { linear: 'linear', airtable: 'airtable', clickup: 'clickup', notion: 'notion', asana: 'asana' };

export function ProviderMark({ id, className }: { id: ProviderPageId; className?: string }) {
  const slug = PROVIDER_BRAND[id];
  if (slug) return <BrandIcon slug={slug} className={className} />;
  const Icon = PROVIDER_ICONS[id];
  return <Icon className={className} aria-hidden />;
}
