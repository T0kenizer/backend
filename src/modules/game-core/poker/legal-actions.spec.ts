import {
  FIXED_LIMIT_MAX_RAISES,
  fixedLimitIncrement,
  legalActionsFor,
  type BettingContext,
} from '@modules/game-core/poker/legal-actions';
import {
  BettingStructure,
  ChipModel,
  PokerAction,
  Street,
  type PokerRules,
} from '@tokenizer/shared/types';

const rules = (bettingStructure = BettingStructure.NoLimit): PokerRules => ({
  blinds: { small: 5, big: 10 },
  ante: 0,
  bettingStructure,
  chipModel: ChipModel.AbstractBalance,
});

const ctx = (overrides: Partial<BettingContext> = {}): BettingContext => ({
  rules: rules(),
  street: Street.Flop,
  currentBet: 0,
  minRaiseTo: 0,
  raiseCount: 0,
  committed: 0,
  stack: 1000,
  potTotal: 100,
  canRaise: true,
  ...overrides,
});

/** The legal actions keyed by action, to read one at a time. */
const byAction = (context: BettingContext) =>
  Object.fromEntries(
    legalActionsFor(context).map((entry) => [entry.action, entry]),
  );

const kinds = (context: BettingContext) =>
  legalActionsFor(context).map((entry) => entry.action);

describe('legalActionsFor', () => {
  describe('in any structure', () => {
    it('should always allow folding, first', () => {
      expect(kinds(ctx())[0]).toBe(PokerAction.Fold);
      expect(kinds(ctx({ currentBet: 50 }))[0]).toBe(PokerAction.Fold);
    });

    it('should offer check, not call, when nothing is owed', () => {
      const actions = kinds(ctx({ currentBet: 20, committed: 20 }));

      expect(actions).toContain(PokerAction.Check);
      expect(actions).not.toContain(PokerAction.Call);
    });

    it('should offer a call up to the current bet', () => {
      expect(byAction(ctx({ currentBet: 50, committed: 10 })).CALL).toEqual({
        action: PokerAction.Call,
        label: 'Call',
        min: 50,
        max: 50,
      });
    });

    it('should cap the call at what the stack can cover', () => {
      const call = byAction(
        ctx({ currentBet: 500, committed: 10, stack: 90 }),
      ).CALL;

      expect(call).toMatchObject({ min: 100, max: 100 });
    });

    it('should offer neither call nor raise with an empty stack', () => {
      const actions = kinds(ctx({ currentBet: 50, stack: 0 }));

      expect(actions).toEqual([PokerAction.Fold]);
    });

    it('should drop bet and raise when raising is closed', () => {
      const actions = kinds(ctx({ currentBet: 50, canRaise: false }));

      expect(actions).toEqual([PokerAction.Fold, PokerAction.Call]);
    });
  });

  describe('no limit', () => {
    it('should open a bet from the big blind up to all in', () => {
      expect(byAction(ctx()).BET).toMatchObject({ min: 10, max: 1000 });
    });

    it('should raise from the minimum raise up to all in', () => {
      const raise = byAction(
        ctx({ currentBet: 50, minRaiseTo: 100, committed: 0 }),
      ).RAISE;

      expect(raise).toMatchObject({ min: 100, max: 1000 });
    });

    it('should allow a short all-in below the minimum raise', () => {
      const actions = byAction(
        ctx({ currentBet: 50, minRaiseTo: 100, stack: 80 }),
      );

      expect(actions.RAISE).toMatchObject({ min: 80, max: 80 });
      expect(actions.ALL_IN).toMatchObject({ min: 80, max: 80 });
    });

    it('should offer all in to the whole stack plus what is committed', () => {
      expect(
        byAction(ctx({ currentBet: 50, committed: 20, stack: 300 })).ALL_IN,
      ).toEqual({
        action: PokerAction.AllIn,
        label: 'All in',
        min: 320,
        max: 320,
      });
    });

    it('should not offer a raise or all in that does not top the bet', () => {
      const actions = kinds(ctx({ currentBet: 200, committed: 0, stack: 150 }));

      expect(actions).not.toContain(PokerAction.Raise);
      expect(actions).not.toContain(PokerAction.AllIn);
      expect(actions).toContain(PokerAction.Call);
    });
  });

  describe('pot limit', () => {
    const potLimit = (overrides: Partial<BettingContext> = {}) =>
      ctx({ rules: rules(BettingStructure.PotLimit), ...overrides });

    it('should cap an opening bet at the pot', () => {
      expect(byAction(potLimit({ potTotal: 150 })).BET).toMatchObject({
        min: 10,
        max: 150,
      });
    });

    it('should cap a raise at the bet plus the pot after calling', () => {
      // 50 to call into a pot of 150: max raise to 50 + 150 + 50 = 250.
      const raise = byAction(
        potLimit({ currentBet: 50, minRaiseTo: 100, potTotal: 150 }),
      ).RAISE;

      expect(raise).toMatchObject({ min: 100, max: 250 });
    });

    it('should never offer an all in action', () => {
      expect(
        kinds(potLimit({ currentBet: 50, minRaiseTo: 100 })),
      ).not.toContain(PokerAction.AllIn);
    });

    it('should keep the cap at least the minimum when the pot is tiny', () => {
      expect(byAction(potLimit({ potTotal: 0 })).BET).toMatchObject({
        min: 10,
        max: 10,
      });
    });
  });

  describe('fixed limit', () => {
    const fixed = (overrides: Partial<BettingContext> = {}) =>
      ctx({ rules: rules(BettingStructure.FixedLimit), ...overrides });

    it('should bet the small increment on the early streets', () => {
      expect(byAction(fixed({ street: Street.Preflop })).BET).toMatchObject({
        min: 10,
        max: 10,
      });
      expect(byAction(fixed({ street: Street.Flop })).BET).toMatchObject({
        min: 10,
        max: 10,
      });
    });

    it('should bet the big increment on the late streets', () => {
      expect(byAction(fixed({ street: Street.Turn })).BET).toMatchObject({
        min: 20,
        max: 20,
      });
      expect(byAction(fixed({ street: Street.River })).BET).toMatchObject({
        min: 20,
        max: 20,
      });
    });

    it('should raise by exactly one increment', () => {
      expect(
        byAction(fixed({ street: Street.Turn, currentBet: 20 })).RAISE,
      ).toMatchObject({ min: 40, max: 40 });
    });

    it('should stop raises once the cap is reached', () => {
      const actions = kinds(
        fixed({ currentBet: 40, raiseCount: FIXED_LIMIT_MAX_RAISES }),
      );

      expect(actions).toEqual([PokerAction.Fold, PokerAction.Call]);
    });

    it('should never offer an all in action', () => {
      expect(kinds(fixed({ currentBet: 10 }))).not.toContain(PokerAction.AllIn);
    });
  });
});

describe('fixedLimitIncrement', () => {
  it.each([
    [Street.Preflop, 10],
    [Street.Flop, 10],
    [Street.Turn, 20],
    [Street.River, 20],
  ])('should be %s → %i with a big blind of 10', (street, increment) => {
    expect(fixedLimitIncrement(rules(), street)).toBe(increment);
  });
});
