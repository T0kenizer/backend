import { buildPots } from '@modules/game-core/poker/pots';

const idFor = (index: number) => `pot-${index}`;

const build = (contributions: Record<string, number>, contenders: string[]) =>
  buildPots(new Map(Object.entries(contributions)), new Set(contenders), idFor);

const totalOf = (pots: { amount: number }[]) =>
  pots.reduce((sum, pot) => sum + pot.amount, 0);

describe('buildPots', () => {
  it('should return no pot when nothing was put in', () => {
    expect(build({ a: 0, b: 0 }, ['a', 'b'])).toEqual([]);
  });

  it('should make a single main pot when everyone put in the same', () => {
    expect(build({ a: 100, b: 100, c: 100 }, ['a', 'b', 'c'])).toEqual([
      {
        id: 'pot-0',
        amount: 300,
        eligibleParticipants: ['a', 'b', 'c'],
        isSidePot: false,
      },
    ]);
  });

  it('should keep folded chips in the pot without making the folder eligible', () => {
    const pots = build({ a: 100, b: 100, folded: 40 }, ['a', 'b']);

    expect(pots).toEqual([
      {
        id: 'pot-0',
        amount: 240,
        eligibleParticipants: ['a', 'b'],
        isSidePot: false,
      },
    ]);
  });

  it('should open a side pot above a short all-in', () => {
    const pots = build({ short: 50, a: 200, b: 200 }, ['short', 'a', 'b']);

    expect(pots).toEqual([
      {
        id: 'pot-0',
        amount: 150,
        eligibleParticipants: ['short', 'a', 'b'],
        isSidePot: false,
      },
      {
        id: 'pot-1',
        amount: 300,
        eligibleParticipants: ['a', 'b'],
        isSidePot: true,
      },
    ]);
  });

  it('should layer one side pot per distinct all-in level', () => {
    const pots = build({ s1: 20, s2: 60, a: 100, b: 100 }, [
      's1',
      's2',
      'a',
      'b',
    ]);

    expect(pots.map((pot) => [pot.amount, pot.eligibleParticipants])).toEqual([
      [80, ['s1', 's2', 'a', 'b']],
      [120, ['s2', 'a', 'b']],
      [80, ['a', 'b']],
    ]);
    expect(pots.map((pot) => pot.isSidePot)).toEqual([false, true, true]);
    expect(pots.map((pot) => pot.id)).toEqual(['pot-0', 'pot-1', 'pot-2']);
  });

  it('should count a folder in every layer they reached', () => {
    // The folder put in 80: 20 in the first layer, 60 in the second.
    const pots = build({ s: 20, a: 100, b: 100, folded: 80 }, ['s', 'a', 'b']);

    expect(pots.map((pot) => pot.amount)).toEqual([80, 220]);
    expect(totalOf(pots)).toBe(300);
  });

  it('should never create or lose chips', () => {
    const contributions = { a: 13, b: 250, c: 75, d: 75, e: 400 };
    const pots = build(contributions, ['a', 'b', 'c', 'e']);

    expect(totalOf(pots)).toBe(813);
  });

  it('should hand a pot nobody contends to the remaining contenders', () => {
    // Everyone still in the hand has put in nothing.
    const pots = build({ folded: 30 }, ['a', 'b']);

    expect(pots).toEqual([
      {
        id: 'pot-0',
        amount: 30,
        eligibleParticipants: ['a', 'b'],
        isSidePot: false,
      },
    ]);
  });

  it('should leave a lone top contributor alone in the last layer', () => {
    // The uncalled part of a bet forms a layer only its owner can win.
    const pots = build({ a: 100, b: 300 }, ['a', 'b']);

    expect(pots.at(-1)).toEqual({
      id: 'pot-1',
      amount: 200,
      eligibleParticipants: ['b'],
      isSidePot: true,
    });
  });
});
