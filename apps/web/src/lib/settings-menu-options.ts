import type { MenuOption } from '@/components/ui/menu-select';
import { intervalOptionsFor } from '@/lib/linear-mirror';

/**
 * Ticket #1348: the option lists of the last native selects in Settings, now drawn by the shared MenuSelect (a native select's popup
 * ignores the theme, so it opened light in dark mode; ruling on #1191). Each list is exactly what the native `<option>`s offered, in the
 * same order, so the swap changes the look and nothing else. They live here, not in the pages, so a unit test can hold each list.
 */

/** GitHub > Code and reviews > Default merge strategy. The API accepts these three values only. */
export const MERGE_STRATEGY_OPTIONS: MenuOption[] = [
  { value: 'squash', label: 'Squash and merge' },
  { value: 'merge', label: 'Create a merge commit' },
  { value: 'rebase', label: 'Rebase and merge' },
];

/** GitHub > Code and reviews > Code theme. */
export const CODE_THEME_OPTIONS: MenuOption[] = [
  { value: 'auto', label: 'Match system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** GitHub > Code and reviews > Code font. */
export const CODE_FONT_OPTIONS: MenuOption[] = [
  { value: 'mono', label: 'Monospace' },
  { value: 'mono_lig', label: 'Monospace (ligatures)' },
  { value: 'system', label: 'System font' },
];

/**
 * Linear > Schedule > How often: the presets, plus the saved value when it is not one of them (`intervalOptionsFor`), so an odd saved
 * interval is shown and never silently replaced. Values are the minutes as a string; the page turns the pick back into a number.
 */
export function linearIntervalOptions(current: number): MenuOption[] {
  return intervalOptionsFor(current).map((o) => ({ value: String(o.minutes), label: o.label }));
}

/**
 * A pick list whose first row is the empty value (Shopify/YouTube "Choose space", Webhooks "All databases"), then one row per item.
 * The empty row stays selectable, as the native `<option value="">` was: on Webhooks it means every database; on the space pickers
 * it is the unchosen state, and the Create button stays disabled while it is picked.
 */
export function blankFirstOptions(blankLabel: string, items: ReadonlyArray<{ id: string; name: string }>): MenuOption[] {
  return [{ value: '', label: blankLabel }, ...items.map((i) => ({ value: i.id, label: i.name }))];
}
