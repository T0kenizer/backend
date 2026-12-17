import {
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
});
