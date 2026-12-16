import { describe, expect, it } from 'vitest';
import { isFullWidthSettingsPath } from './settings-column';

describe('isFullWidthSettingsPath', () => {
  it('widens only the access matrix, and keeps every other Settings page in the column', () => {
    expect(isFullWidthSettingsPath('/w/abc/settings/access')).toBe(true);
    for (const p of ['/w/abc/settings/members', '/w/abc/settings/teams', '/w/abc/settings/teams/cs', '/w/abc/settings/members/omar', '/w/abc/settings/general'])
      expect(isFullWidthSettingsPath(p), p).toBe(false);
  });
});
