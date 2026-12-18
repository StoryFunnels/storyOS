import { describe, expect, it } from 'vitest';
import { foldLine, icsText, renderIcs } from './time-off-ics';
import { localMoment, shortDate, whosOutText } from './time-off-whos-out.service';
import { mintFeedToken, parseFeedToken, verifyFeedSignature } from './time-off-feed-token';
import { redactUrl } from '../common/request-logging';

const WS = '3448c14b-70f3-41bc-9188-839029be9f7e';
const MEMBERSHIP = 'a1b2c3d4-0000-4000-8000-00000000abcd';

describe('ticket #1435 - the iCal writer', () => {
  it('escapes text and folds at 75 octets without splitting a multi-byte character', () => {
    expect(icsText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne');
    const long = `SUMMARY:${'é'.repeat(60)}`;
    const folded = foldLine(long);
    for (const line of folded.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    expect(folded.replace(/\r\n /g, '')).toBe(long);
  });

  it('writes an all-day event with an exclusive end and CRLF line ends', () => {
    const text = renderIcs('Time off, Acme', [{ uid: 'u1@storyos', start: '2027-01-30', end: '2027-01-31', summary: 'Ana - Vacation' }], new Date('2027-01-01T10:00:00Z'));
    expect(text).toContain('X-WR-CALNAME:Time off\\, Acme\r\n');
    expect(text).toContain('DTSTART;VALUE=DATE:20270130\r\nDTEND;VALUE=DATE:20270201\r\n');
    expect(text).toContain('DTSTAMP:20270101T100000Z');
    expect(text.split('\r\n').every((l) => !l.includes('\n'))).toBe(true);
  });
});

describe("ticket #1435 - the who's-out helpers", () => {
  it('says the day and the line the ticket shows', () => {
    expect(shortDate('2027-01-09')).toBe('9 Jan');
    expect(whosOutText([{ name: 'Anton', detail: 'vacation, back 9 Jan' }, { name: 'Illia', detail: 'sick, back 10 Jan' }])).toBe('Out today: Anton (vacation, back 9 Jan), Illia (sick, back 10 Jan)');
  });
  it('reads the local day and hour in a zone, and falls back to UTC for a zone it does not know', () => {
    const t = new Date('2027-06-15T23:30:00Z');
    expect(localMoment(t, 'UTC')).toEqual({ date: '2027-06-15', hour: 23 });
    expect(localMoment(t, 'Asia/Tokyo')).toEqual({ date: '2027-06-16', hour: 8 });
    expect(localMoment(t, 'America/Los_Angeles')).toEqual({ date: '2027-06-15', hour: 16 });
    expect(localMoment(t, 'Not/AZone')).toEqual({ date: '2027-06-15', hour: 23 });
  });
});

describe('ticket #1435 - the feed token', () => {
  it('round-trips, and only verifies for the exact workspace, person, membership and version it was signed for', () => {
    const token = mintFeedToken(WS, 'user-1', MEMBERSHIP, 3);
    expect(token.length).toBeLessThan(80); // Fastify refuses a path parameter over 100 characters
    const parsed = parseFeedToken(`${token}.ics`)!;
    expect(parsed).toMatchObject({ membershipId: MEMBERSHIP, version: 3 });
    expect(verifyFeedSignature(parsed, WS, 'user-1')).toBe(true);
    expect(verifyFeedSignature(parsed, WS, 'user-2')).toBe(false);
    expect(verifyFeedSignature(parsed, 'a1b2c3d4-0000-4000-8000-000000000000', 'user-1')).toBe(false);
    expect(verifyFeedSignature({ ...parsed, version: 4 }, WS, 'user-1')).toBe(false);
    expect(verifyFeedSignature({ ...parsed, membershipId: 'a1b2c3d4-0000-4000-8000-00000000abce' }, WS, 'user-1')).toBe(false);
  });
  it('has ONE spelling: a final character that decodes to the same bytes is refused in both parts (the last character holds only 4 real bits)', () => {
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const twin = (part: string) => {
      const i = ALPHABET.indexOf(part.slice(-1));
      return part.slice(0, -1) + ALPHABET[(i & ~3) | ((i + 1) & 3)];
    };
    const [payload, sig] = mintFeedToken(WS, 'user-1', MEMBERSHIP, 3).split('.') as [string, string];
    expect(parseFeedToken(`${payload}.${sig}`)).not.toBeNull();
    expect(Buffer.from(twin(sig), 'base64url').equals(Buffer.from(sig, 'base64url'))).toBe(true);
    expect(parseFeedToken(`${payload}.${twin(sig)}`)).toBeNull();
    expect(parseFeedToken(`${twin(payload)}.${sig}`)).toBeNull();
  });
  it('rejects every malformed shape without throwing', () => {
    for (const bad of ['', '.', 'x', 'a.b', 'a.b.c', '!!.??', `${'A'.repeat(27)}.${'A'.repeat(42)}`, `${'A'.repeat(26)}.${'A'.repeat(43)}`]) expect(parseFeedToken(bad), bad).toBeNull();
  });
});

describe('ticket #1435 - the token never reaches a request log', () => {
  it('redacts the feed URL segment (and leaves the rest of the path)', () => {
    const token = mintFeedToken(WS, 'user-1', MEMBERSHIP, 1);
    const logged = redactUrl(`/api/v1/public/time-off-feed/${token}.ics`);
    expect(logged).toBe('/api/v1/public/time-off-feed/[redacted]');
    expect(logged).not.toContain(token.slice(0, 10));
  });
});
