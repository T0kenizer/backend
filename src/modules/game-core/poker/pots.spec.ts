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
});
