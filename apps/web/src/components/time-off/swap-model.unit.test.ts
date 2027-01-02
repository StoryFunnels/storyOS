import { describe, expect, it } from 'vitest';
import { NO_SWAP, changePair, pairsOf, removePair, swapBlocked, swapCost, swapPrompt, tapSwap, type SwapDraft } from './swap-model';

// 2027-01: Mon 4 … Fri 8 work; Sat 9, Sun 10 do not; Mon 18 is a holiday.
const works = (d: string) => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w !== 0 && w !== 6 && d !== '2027-01-18'; };
const label = (d: string) => d;
const tap = (d: SwapDraft, day: string) => tapSwap(d, day, works, label);

describe('tapSwap', () => {
  it('a working day tapped first is the day off, then the next tap is the day worked and the pair drops into the list', () => {
    const a = tap(NO_SWAP, '2027-01-05');
    expect(a.draft.off).toBe('2027-01-05');
    const b = tap(a.draft, '2027-01-09');
    expect(b.draft.pairs).toEqual([{ off: '2027-01-05', work: '2027-01-09' }]);
    expect([b.draft.off, b.draft.work]).toEqual([null, null]);
  });
  it('a weekend or holiday tapped first fills "day you work instead", and the next working day completes the pair', () => {
    const a = tap(NO_SWAP, '2027-01-09');
    expect(a.ask).toBeNull();
    expect(a.draft.work).toBe('2027-01-09');
    expect(tap(a.draft, '2027-01-05').draft.pairs).toEqual([{ off: '2027-01-05', work: '2027-01-09' }]);
    expect(tap(NO_SWAP, '2027-01-18').draft.work).toBe('2027-01-18');
  });
  it('a non-working day tapped in the Day off field asks, and changes nothing until answered', () => {
    const r = tapSwap({ ...NO_SWAP, active: 'off' }, '2027-01-09', works, () => 'Saturday');
    expect(r.ask).toMatchObject({ field: 'work', actionLabel: 'Use as day worked' });
    expect(r.ask?.message).toBe("Saturday isn't a working day. Tap it as the day you work instead?");
    expect(r.draft.work).toBeNull();
  });
  it('never fails silently: a day already in the request says so', () => {
    const d: SwapDraft = { pairs: [{ off: '2027-01-05', work: '2027-01-09' }], off: null, work: null, active: null };
    const r = tap(d, '2027-01-05');
    expect(r.note).toMatch(/already in this request/);
    expect(r.draft).toBe(d);
  });
  it('the same day cannot be both fields', () => {
    const a = tap(NO_SWAP, '2027-01-05');
    expect(tap(a.draft, '2027-01-05').note).toMatch(/already picked/);
  });
  it('a past day is fine', () => {
    expect(tap(NO_SWAP, '2026-12-01').draft.off).toBe('2026-12-01');
  });
});

describe('the list', () => {
  const d: SwapDraft = { pairs: [{ off: '2027-01-05', work: '2027-01-09' }, { off: '2027-01-06', work: '2027-01-10' }], off: null, work: null, active: null };
  it('Remove drops one pair', () => expect(removePair(d, 0).pairs).toEqual([d.pairs[1]]));
  it('Change takes the pair back into the fields, day off first', () => {
    const c = changePair(d, 1);
    expect(c.pairs).toEqual([d.pairs[0]]);
    expect([c.off, c.work, c.active]).toEqual(['2027-01-06', '2027-01-10', 'off']);
  });
});

describe('cost, prompt and what blocks a send', () => {
  it('counts swaps and never touches the allowance', () => {
    expect(swapCost(2)).toBe('2 swaps · no days from your allowance');
    expect(swapCost(1)).toBe('1 swap · no days from your allowance');
  });
  it('leads through the fields', () => {
    expect(swapPrompt(NO_SWAP, label)).toBe('Tap the day you take off.');
    expect(swapPrompt({ ...NO_SWAP, off: '2027-01-05' }, label)).toMatch(/Now tap the day you work instead/);
  });
  it('blocks an empty request, a half-finished pair and a booked day; allows a clean one', () => {
    const ok: SwapDraft = { pairs: [{ off: '2027-01-05', work: '2027-01-09' }], off: null, work: null, active: null };
    expect(swapBlocked(NO_SWAP, () => false)).toMatch(/Pick a day off/);
    expect(swapBlocked({ ...ok, off: '2027-01-06' }, () => false)).toMatch(/Finish this swap/);
    expect(swapBlocked(ok, (x) => x === '2027-01-09')).toMatch(/already have time off/);
    expect(swapBlocked(ok, () => false)).toBeNull();
  });
});

describe('pairsOf', () => {
  it('reads a booking back as its pairs', () => {
    const e = [
      { id: 'g:o0', group: 'g', kind: 'off', day: '2027-01-05', pair: 'g:w0' },
      { id: 'g:w0', group: 'g', kind: 'work', day: '2027-01-09', pair: 'g:o0' },
      { id: 'x:o0', group: 'x', kind: 'off', day: '2027-02-01', pair: 'x:w0' },
    ];
    expect(pairsOf(e, 'g')).toEqual([{ off: '2027-01-05', work: '2027-01-09' }]);
  });
});
