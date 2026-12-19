import { describe, expect, it } from 'vitest';
import { confirmRotateFeed, confirmTurnOffFeed } from './settings-confirmations';
import { timeZoneOptions, whosOutDestination, withCurrentZone } from './time-off-whos-out';

describe("who's out settings (ticket #1462)", () => {
  it('UTC is first, every other zone follows once, and a stored zone the list lacks is kept', () => {
    const z = timeZoneOptions();
    expect(z[0]).toBe('UTC');
    expect(z.filter((x) => x === 'UTC')).toHaveLength(1);
    expect(z).toContain('Europe/Berlin');
    expect(withCurrentZone(['UTC', 'Europe/Berlin'], 'Europe/Kyiv')[0]).toBe('Europe/Kyiv');
    expect(withCurrentZone(['UTC', 'Europe/Berlin'], 'Europe/Berlin')).toEqual(['UTC', 'Europe/Berlin']);
  });

  it('says Slack with its channel when connected, the Inbox when not, and never claims Slack without a connection', () => {
    const on = whosOutDestination({ connected: true, detail: 'Posts to #team' });
    expect(on.where).toBe('slack');
    expect(on.text).toContain('Posts to #team');
    expect(on.text).toContain('Inbox instead');
    for (const off of [undefined, { connected: false } as never]) {
      const d = whosOutDestination(off);
      expect(d.where).toBe('inbox');
      expect(d.text).not.toContain('Posts to');
    }
  });

  it('Rotate and Turn off are danger confirms that say the old address stops working', () => {
    for (const c of [confirmRotateFeed(), confirmTurnOffFeed()]) {
      expect(c.danger).toBe(true);
      expect(c.message).toContain('stops working right away');
    }
    expect(confirmRotateFeed().confirmLabel).not.toBe(confirmTurnOffFeed().confirmLabel);
  });
});
