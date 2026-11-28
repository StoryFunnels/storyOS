import { describe, expect, it } from 'vitest';
import { isRecordIdSegment, locatedRecordHref } from './record-link';

const ids = {
  workspace_id: '3448c14b-70f3-41bc-9188-839029be9f7e',
  database_id: '3f743dcd-d5ca-47c0-a676-72f40934119b',
  record_id: '31aebe1b-b13d-405f-b2da-c6f3f774560c',
};
const page = `/w/${ids.workspace_id}/d/${ids.database_id}/r/${ids.record_id}`;

describe('#1394 locatedRecordHref', () => {
  it('builds the record page', () => expect(locatedRecordHref(ids)).toBe(page));

  // The three link shapes the API emits today: comment email / Slack comment (`?comment=`), watcher email and Slack subscription (bare).
  it('keeps the comment deep link, the bare link and a hash', () => {
    expect(locatedRecordHref(ids, '?comment=9c1f')).toBe(`${page}?comment=9c1f`);
    expect(locatedRecordHref(ids, '')).toBe(page);
    expect(locatedRecordHref(ids, '?comment=9c1f', '#c-9c1f')).toBe(`${page}?comment=9c1f#c-9c1f`);
    expect(locatedRecordHref(ids, '?', '#')).toBe(page);
  });

  it('builds no path from an id that is not a uuid', () => {
    expect(locatedRecordHref({ ...ids, workspace_id: '../admin' })).toBeNull();
    expect(locatedRecordHref({ ...ids, record_id: '1/../../x' })).toBeNull();
  });
});

describe('#1394 isRecordIdSegment', () => {
  it('accepts a uuid and refuses everything else', () => {
    expect(isRecordIdSegment(ids.record_id)).toBe(true);
    for (const s of ['', 'not-a-uuid', '12', `${ids.record_id}x`]) expect(isRecordIdSegment(s)).toBe(false);
  });
});
