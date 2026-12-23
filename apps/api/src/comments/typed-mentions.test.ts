import { describe, expect, it } from 'vitest';
import { applyTypedMentions, buildNameIndex, namedCandidateIds } from './typed-mentions';
import type { CommentBody } from './comments.service';

/**
 * Ticket #1481 - "@Full Name" typed into a comment's text becomes a mention only when it is certain who is meant. A wrong mention pings a
 * real person; a missed one costs a warning. Each rule below has a case that FAILS when the rule is removed (checked by mutation).
 */
const ada = { userId: 'u-ada', name: 'Ada Lovelace' };
const alan = { userId: 'u-alan', name: 'Alan Turing' };
const john1 = { userId: 'u-john-1', name: 'John Benito' };
const john2 = { userId: 'u-john-2', name: 'john  benito' };
const johnSmith = { userId: 'u-john-s', name: 'John Benito Smith' };
const cher = { userId: 'u-cher', name: 'Cher' }; // one word: never converts
const everyone = new Set([ada, alan, john1, john2, johnSmith, cher].map((p) => p.userId));

const legacy = (text: string): CommentBody => [{ type: 'text', text }];
const run = (body: CommentBody, people = [ada, alan, cher], canMention: ReadonlySet<string> = everyone) =>
  applyTypedMentions(body, buildNameIndex(people), canMention);

describe('what converts', () => {
  it('an exact full name, any case, becomes a mention and the text around it is kept in order', () => {
    const out = run(legacy('Hi @ada LOVELACE, can you check? Thanks'));
    expect(out.body).toEqual([
      { type: 'text', text: 'Hi ' },
      { type: 'mention', user_id: 'u-ada' },
      { type: 'text', text: ', can you check? Thanks' },
    ]);
    expect(out.converted).toEqual([{ user_id: 'u-ada', name: 'Ada Lovelace' }]);
    expect(out.warnings).toEqual([]);
  });

  it('two people, and the same person twice, each give one entry in `converted`', () => {
    const out = run(legacy('@Ada Lovelace and @Alan Turing, @Ada Lovelace again'));
    expect(out.converted.map((c) => c.user_id)).toEqual(['u-ada', 'u-alan']);
    expect((out.body as Array<{ type: string }>).filter((s) => s.type === 'mention')).toHaveLength(3);
  });

  it('a name that is only the start of a longer word is not the name', () => {
    expect(run(legacy('@Ada Lovelaceson wrote this')).converted).toEqual([]);
    expect(run(legacy('@Ada Lovelace2 wrote this')).converted).toEqual([]);
  });

  it('a possessive and sentence punctuation after the name are fine', () => {
    expect(run(legacy("ask @Ada Lovelace's team")).converted).toHaveLength(1);
    expect(run(legacy('ok @Ada Lovelace.')).converted).toHaveLength(1);
  });

  it('the longest name wins: "@John Benito Smith" is Smith, not John Benito followed by a word', () => {
    const out = run(legacy('@John Benito Smith please'), [john1, johnSmith]);
    expect(out.converted).toEqual([{ user_id: 'u-john-s', name: 'John Benito Smith' }]);
  });

  it('a BlockNote body: the text run is split around a real mention node, styles kept, an existing mention untouched', () => {
    const body: CommentBody = {
      format: 'blocknote',
      doc: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'cc ', styles: { bold: true } },
            { type: 'mention', props: { kind: 'user', id: 'u-alan', label: 'Alan Turing' } },
            { type: 'text', text: ' and @Ada Lovelace now', styles: { italic: true } },
          ],
        },
      ],
    };
    const out = run(body);
    expect(out.converted).toEqual([{ user_id: 'u-ada', name: 'Ada Lovelace' }]);
    expect((out.body as { doc: unknown[] }).doc).toEqual([
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'cc ', styles: { bold: true } },
          { type: 'mention', props: { kind: 'user', id: 'u-alan', label: 'Alan Turing' } },
          { type: 'text', text: ' and ', styles: { italic: true } },
          { type: 'mention', props: { kind: 'user', id: 'u-ada', label: 'Ada Lovelace' } },
          { type: 'text', text: ' now', styles: { italic: true } },
        ],
      },
    ]);
  });
});

describe('what never converts, and what is said about it', () => {
  it('a first name alone is not a name: left as text, with a warning', () => {
    const out = run(legacy('@Ada can you look'));
    expect(out.body).toEqual(legacy('@Ada can you look'));
    expect(out.converted).toEqual([]);
    expect(out.warnings.map((w) => [w.text, w.reason])).toEqual([['@Ada', 'not_matched']]);
  });

  it('a one-word display name never converts (which Cher is a guess)', () => {
    const out = run(legacy('@Cher hello'));
    expect(out.converted).toEqual([]);
    expect(out.warnings).toHaveLength(1);
  });

  it('two members with the same name: not converted, reason ambiguous', () => {
    const out = run(legacy('@John Benito are you there'), [john1, john2]);
    expect(out.converted).toEqual([]);
    expect(out.body).toEqual(legacy('@John Benito are you there'));
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatchObject({ text: '@John Benito', reason: 'ambiguous' });
    expect(out.warnings[0]!.message).toContain('more than one member');
  });

  it('a full name of nobody, and a real person the caller said cannot see the record, read the SAME way: no confirmation either exists', () => {
    const nobody = run(legacy('@Grace Hopper hi'));
    const hidden = run(legacy('@Alan Turing hi'), [ada, alan], new Set(['u-ada']));
    expect(nobody.converted).toEqual([]);
    expect(hidden.converted).toEqual([]);
    expect(nobody.warnings[0]).toMatchObject({ reason: 'not_matched' });
    expect(hidden.warnings[0]).toMatchObject({ reason: 'not_matched' });
    // identical wording apart from the typed text: nothing in the message tells the two apart
    expect(hidden.warnings[0]!.message.replace('@Alan Turing', '@X')).toBe(nobody.warnings[0]!.message.replace('@Grace Hopper', '@X'));
    expect(JSON.stringify(hidden)).not.toContain('u-alan');
  });

  it('an email address is not a mention, even one that ends in a member\'s name', () => {
    for (const t of ['write to ada@Ada Lovelace.com', 'mail a.b@Alan Turing.org', 'x@Ada Lovelace']) {
      const out = run(legacy(t));
      expect(out.converted, t).toEqual([]);
      expect(out.warnings, t).toEqual([]);
    }
  });

  it('inside `code`, a fenced block or a quoted line it is left alone and not even warned about', () => {
    for (const t of ['use `@Ada Lovelace` syntax', '```\n@Ada Lovelace\n```', '> @Ada Lovelace said so', 'see `@Nobody Atall` here']) {
      const out = run(legacy(t));
      expect(out.converted, t).toEqual([]);
      expect(out.warnings, t).toEqual([]);
      expect(out.body, t).toEqual(legacy(t));
    }
  });

  it('a code-styled run, a link, a code block and a quote block in BlockNote are untouched', () => {
    const body: CommentBody = {
      format: 'blocknote',
      doc: [
        { type: 'paragraph', content: [{ type: 'text', text: '@Ada Lovelace', styles: { code: true } }] },
        { type: 'paragraph', content: [{ type: 'link', href: 'https://x.test', content: [{ type: 'text', text: '@Ada Lovelace', styles: {} }] }] },
        { type: 'codeBlock', content: [{ type: 'text', text: '@Ada Lovelace', styles: {} }] },
        { type: 'quote', content: [{ type: 'text', text: '@Ada Lovelace', styles: {} }] },
      ],
    };
    const out = run(body);
    expect(out.converted).toEqual([]);
    expect(out.warnings).toEqual([]);
    expect(out.body).toBe(body);
  });

  it('nothing but plain words: the body comes back identical (same object), no warnings', () => {
    const body = legacy('status: done, see ticket #12 - no mentions here');
    const out = run(body);
    expect(out.body).toBe(body);
    expect(out.warnings).toEqual([]);
  });

  it('an existing legacy mention segment and a record segment are untouched', () => {
    const body: CommentBody = [
      { type: 'mention', user_id: 'u-alan' },
      { type: 'text', text: ' and @Ada Lovelace' },
      { type: 'record', record_id: 'r1', database_id: 'd1' },
    ];
    const out = run(body);
    expect(out.body).toEqual([
      { type: 'mention', user_id: 'u-alan' },
      { type: 'text', text: ' and ' },
      { type: 'mention', user_id: 'u-ada' },
      { type: 'record', record_id: 'r1', database_id: 'd1' },
    ]);
  });

  it('warnings are deduplicated and capped', () => {
    const many = Array.from({ length: 30 }, (_, i) => `@Person${String.fromCharCode(65 + (i % 26))}${i} X`).join(' ');
    const out = run(legacy(`${many} @Ada ${many}`));
    expect(out.warnings.length).toBeLessThanOrEqual(10);
    const same = run(legacy('@Ada @Ada @ada'));
    expect(same.warnings).toHaveLength(1);
  });

  it('with no multi-word names at all, nothing converts and the typed name is still reported', () => {
    const out = run(legacy('@Ada Lovelace'), [cher]);
    expect(out.converted).toEqual([]);
    expect(out.warnings).toHaveLength(1);
  });
});

describe('namedCandidateIds (pass one: whose access to check)', () => {
  it('lists the people named in full exactly once, never an ambiguous name', () => {
    const idx = buildNameIndex([ada, alan, john1, john2]);
    expect(namedCandidateIds(legacy('@Ada Lovelace @Alan Turing @Ada Lovelace @John Benito @Nobody Here'), idx).sort()).toEqual(['u-ada', 'u-alan']);
  });
});
