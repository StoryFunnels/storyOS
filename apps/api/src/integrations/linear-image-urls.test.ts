import { describe, expect, it } from 'vitest';
import { findLinearUploadUrls, isLinearUploadUrl, linearUploadKey, redactLinearUrl, rewriteLinearUploadUrls } from './linear-image-urls';

/**
 * Ticket #1478 - which addresses are Linear's (and so may be sent the Linear key), and what a rewrite changes.
 * Fake addresses only.
 */
const GOOD = 'https://uploads.linear.app/org-1/a1/b2';

describe('isLinearUploadUrl: the host is compared exactly', () => {
  it('accepts the real upload host over https (any letter case; a query is allowed)', () => {
    expect(isLinearUploadUrl(GOOD)).toBe(true);
    expect(isLinearUploadUrl('HTTPS://UPLOADS.LINEAR.APP/o/a')).toBe(true);
    expect(isLinearUploadUrl(`${GOOD}?signature=abc`)).toBe(true);
  });

  it.each([
    ['http scheme', 'http://uploads.linear.app/o/a'],
    ['a lookalike suffix', 'https://uploads.linear.app.evil.test/o/a'],
    ['a lookalike prefix', 'https://notuploads.linear.app/o/a'],
    ['the host in the path', 'https://evil.test/uploads.linear.app/o/a'],
    ['the host in the query', 'https://evil.test/?u=https://uploads.linear.app/o/a'],
    ['userinfo naming Linear (the host is evil.test)', 'https://uploads.linear.app@evil.test/o/a'],
    ['userinfo ON Linear', 'https://user:pw@uploads.linear.app/o/a'],
    ['another port', 'https://uploads.linear.app:8443/o/a'],
    ['a parent domain', 'https://linear.app/o/a'],
    ['a sibling', 'https://cdn.linear.app/o/a'],
    ['no path', 'https://uploads.linear.app'],
    ['a backslash trick', 'https://evil.test\\@uploads.linear.app/o/a'],
    ['not a URL', 'uploads.linear.app/o/a'],
    ['a data URL', 'data:text/plain,uploads.linear.app'],
  ])('refuses %s', (_label, raw) => {
    expect(isLinearUploadUrl(raw)).toBe(false);
  });
});

describe('findLinearUploadUrls', () => {
  it('finds the address in every shape the importer stores (link href, plain text, image block url) and nowhere else', () => {
    const blocks = [
      { type: 'paragraph', content: [{ type: 'text', text: '!', styles: {} }, { type: 'link', href: GOOD, content: [{ type: 'text', text: 'UAT mockup', styles: {} }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: '![](https://uploads.linear.app/o/plain)', styles: {} }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'see https://uploads.linear.app/o/bare for it', styles: {} }] },
      { type: 'image', props: { url: 'https://uploads.linear.app/o/block', caption: '' } },
      { type: 'paragraph', content: [{ type: 'link', href: 'https://example.com/pic.png', content: [] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'https://uploads.linear.app.evil.test/o/x and https://evil.test/?u=https://uploads.linear.app/o/y', styles: {} }] },
      { type: 'paragraph', content: [{ type: 'link', href: 'https://uploads.linear.app@evil.test/o/z', content: [] }] },
    ];
    expect(findLinearUploadUrls(blocks)).toEqual([GOOD, 'https://uploads.linear.app/o/plain', 'https://uploads.linear.app/o/bare', 'https://uploads.linear.app/o/block']);
  });

  it('reads a legacy comment (an array of text segments) too', () => {
    expect(findLinearUploadUrls([{ type: 'text', text: `look: ${GOOD}` }])).toEqual([GOOD]);
  });
});

describe('rewriteLinearUploadUrls changes the address and nothing else', () => {
  const copy = '/api/v1/files/11111111-1111-1111-1111-111111111111';
  const doc = () => [
    { id: 'b1', type: 'heading', props: { level: 2, textColor: 'default' }, content: [{ type: 'text', text: 'Mockups', styles: { bold: true } }], children: [] },
    { id: 'b2', type: 'paragraph', content: [{ type: 'text', text: '!', styles: {} }, { type: 'link', href: GOOD, content: [{ type: 'text', text: 'UAT mockup', styles: { italic: true } }] }], children: [{ id: 'b3', type: 'image', props: { url: GOOD, caption: 'cap', name: 'n' }, children: [] }] },
    { id: 'b4', type: 'paragraph', content: [{ type: 'text', text: `before ![](${GOOD}) after, and https://evil.test/?u=${GOOD}`, styles: {} }] },
    { id: 'b5', type: 'paragraph', content: [{ type: 'link', href: 'https://example.com/keep', content: [] }] },
  ];

  it('swaps the address wherever it is, leaves every other byte, and keeps key order', () => {
    const before = doc();
    const { value, changed } = rewriteLinearUploadUrls(before, new Map([[GOOD, copy]]));
    expect(changed).toBe(true);
    // The document we started with, with ONLY the three addresses swapped by hand, is the result: byte for byte, in the same key order.
    const expected = JSON.parse(JSON.stringify(before).replaceAll(`before ![](${GOOD}) after`, `before ![](${copy}) after`).replaceAll(`"href":"${GOOD}"`, `"href":"${copy}"`).replaceAll(`"url":"${GOOD}"`, `"url":"${copy}"`));
    expect(JSON.stringify(value)).toBe(JSON.stringify(expected));
    // The address inside ANOTHER host's query is not Linear's to rewrite.
    expect(JSON.stringify(value)).toContain(`https://evil.test/?u=${GOOD}`);
    // The input is not mutated.
    expect(JSON.stringify(before)).toBe(JSON.stringify(doc()));
  });

  it('shares untouched subtrees with the input (a node is copied only on the path to a change)', () => {
    const before = doc();
    const { value } = rewriteLinearUploadUrls(before, new Map([[GOOD, copy]]));
    expect(value[0]).toBe(before[0]);
    expect(value[3]).toBe(before[3]);
    expect(value[1]).not.toBe(before[1]);
  });

  it('reports no change when no address is in the map, and leaves an unmapped address alone', () => {
    const before = doc();
    const r = rewriteLinearUploadUrls(before, new Map([['https://uploads.linear.app/o/other', copy]]));
    expect(r.changed).toBe(false);
    expect(r.value).toBe(before);
  });
});

describe('redaction and keys', () => {
  it('drops the query and fragment (they can carry a token) from what a report shows', () => {
    expect(redactLinearUrl(`${GOOD}?token=SECRET#frag`)).toBe(GOOD);
    expect(redactLinearUrl('https://evil.test/x')).not.toContain('evil');
  });
  it('gives one image one key whatever its query', () => {
    expect(linearUploadKey(`${GOOD}?a=1`)).toBe(linearUploadKey(`${GOOD}?a=2`));
    expect(linearUploadKey(GOOD)).not.toBe(linearUploadKey('https://uploads.linear.app/org-1/a1/b3'));
    expect(linearUploadKey(GOOD)).toMatch(/^[0-9a-f]{24}$/);
  });
});
