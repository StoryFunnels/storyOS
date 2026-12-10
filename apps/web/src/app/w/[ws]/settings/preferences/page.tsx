'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { useTheme } from '@/lib/theme';
import type { ThemePreference } from '@/lib/theme';
import { usePreferences, useUpdatePreferences } from '@/lib/preferences';
import type { UserPreferences } from '@/lib/preferences';
import { formatDate, formatDateTime, friendlyDateExample, DEFAULT_REGIONAL } from '@/lib/format';
import { Segmented } from '@/components/ui/segmented';
import { DefaultWorkspaceSelect } from '@/components/settings/default-workspace-select';
import { SettingsBox, SettingsPageBody, SettingsPageHeader, SettingsRow } from '@/components/settings/settings-chrome';

const THEMES: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
];

type Regional = UserPreferences['regional'];
/** A function, not a constant: the Friendly example is drawn from today's date in the viewer's own order (ticket #1283 item 1). */
const dateOptions = (now: Date): { value: Regional['dateFormat']; label: string }[] => [
  { value: 'system', label: `Friendly (${friendlyDateExample(now)})` },
  { value: 'MDY', label: 'MM/DD/YYYY' },
  { value: 'DMY', label: 'DD/MM/YYYY' },
  { value: 'YMD', label: 'YYYY-MM-DD' },
];
const TIME_OPTIONS: { value: Regional['timeFormat']; label: string }[] = [
  { value: 'system', label: 'System default' },
  { value: '12h', label: '12-hour' },
  { value: '24h', label: '24-hour' },
];
const WEEK_OPTIONS: { value: Regional['firstDayOfWeek']; label: string }[] = [
  { value: 'system', label: 'System default' },
  { value: 'sunday', label: 'Sunday' },
  { value: 'monday', label: 'Monday' },
  { value: 'saturday', label: 'Saturday' },
];

/** A segmented control whose options wrap inside it when the row is narrower than they are (a phone), never clipped. */
const WRAPPING_SEGMENTED = 'max-w-full flex-wrap';

/**
 * Preferences (ticket #1189, Dara's #974 design): one box, one row per preference, the words on the left and the control on the
 * right. Every choice the page offered is still offered. Every preference is the drawn segmented control, as in the design, so all
 * the choices are visible at rest: the theme, the date format, the time format and the first day of the week (ticket #1411; the date
 * format and the week were menus before it). The default workspace stays a menu, because its list varies.
 */
export default function PreferencesPage() {
  const { preference, setPreference } = useTheme();
  const prefs = usePreferences();
  const update = useUpdatePreferences();
  const regional = prefs.data?.regional ?? DEFAULT_REGIONAL;

  const setRegional = (patch: Partial<Regional>) =>
    update.mutate({ regional: patch }, { onError: () => toast.error('Could not save — try again') });

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <SettingsPageHeader title="Preferences" lead="Only for you." />

      <SettingsPageBody>
        <SettingsBox>
          <SettingsRow title="Theme" description="System follows your device setting. Applies on this browser.">
            <Segmented
              label="Theme"
              value={preference}
              onChange={setPreference}
              options={THEMES.map(({ value, label, icon: Icon }) => ({
                value,
                label: (
                  <span className="flex items-center gap-1.5">
                    <Icon className="h-3.5 w-3.5" aria-hidden /> {label}
                  </span>
                ),
              }))}
            />
          </SettingsRow>
          <SettingsRow
            title="Date format"
            description={`How dates display across the app. Now: ${formatDate(new Date(), { ...regional }, { relative: false })}`}
          >
            {/* Every choice visible at rest (ticket #1411). max-w-full + flex-wrap: at 390 the four labels wrap onto a second line inside the control instead of being clipped. */}
            <Segmented
              label="Date format"
              value={regional.dateFormat}
              onChange={(v) => setRegional({ dateFormat: v })}
              options={dateOptions(new Date()).map((o) => ({ ...o, disabled: prefs.isLoading }))}
              className={WRAPPING_SEGMENTED}
            />
          </SettingsRow>
          <SettingsRow title="Time format" description={`12-hour or 24-hour clock. Now: ${formatDateTime(new Date(), regional, { relative: false })}`}>
            <Segmented
              label="Time format"
              value={regional.timeFormat}
              onChange={(v) => setRegional({ timeFormat: v })}
              options={TIME_OPTIONS.map((o) => ({ ...o, disabled: prefs.isLoading }))}
            />
          </SettingsRow>
          <SettingsRow title="Week starts on" description="The first day of the week, where one is shown.">
            <Segmented
              label="Week starts on"
              value={regional.firstDayOfWeek}
              onChange={(v) => setRegional({ firstDayOfWeek: v })}
              options={WEEK_OPTIONS.map((o) => ({ ...o, disabled: prefs.isLoading }))}
              className={WRAPPING_SEGMENTED}
            />
          </SettingsRow>
          <SettingsRow title="Default workspace" description="Opens when you go to the app root. Your choice is saved to your account.">
            <DefaultWorkspaceSelect />
          </SettingsRow>
        </SettingsBox>
      </SettingsPageBody>
    </div>
  );
}
