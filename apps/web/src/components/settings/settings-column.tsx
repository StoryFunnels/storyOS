'use client';

import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The Settings page column (ticket #1186, see the layout): 644px, 720px from 1366px. Ticket #1427 (Otto's ruling on Dara's access
 * matrix) lets ONE page use the full content width: the matrix is a table of teams across, so a 644px column makes it scroll
 * sideways for no reason. It is a named list, not a prop each page sets, so a page cannot quietly widen itself.
 * Horizontal scroll inside the matrix's own box stays as the fallback on a narrow screen.
 */
export const FULL_WIDTH_SETTINGS_PATHS: readonly string[] = ['/settings/access'];

export const isFullWidthSettingsPath = (pathname: string): boolean => FULL_WIDTH_SETTINGS_PATHS.some((p) => pathname.endsWith(p));

export function SettingsColumn({ children }: { children: ReactNode }) {
  const wide = isFullWidthSettingsPath(usePathname() ?? '');
  return (
    <div
      data-testid="settings-column"
      data-wide={wide || undefined}
      className={cn('box-content px-4 pb-8 pt-4 sm:px-7 sm:pt-[22px] [&>*]:mx-0! [&>*]:max-w-none! [&>*]:p-0!', !wide && 'max-w-[644px] min-[1366px]:max-w-[720px]')}
    >
      {children}
    </div>
  );
}
