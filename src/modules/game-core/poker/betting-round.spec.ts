import { BettingRound } from '@modules/game-core/poker/betting-round';
import { Participant } from '@modules/game-core/runtime/participant';
import {
  ParticipantRole,
  ParticipantStatus,
  Street,
} from '@tokenizer/shared/types';

/** Seats named a, b, c… all claimed, with the stacks given. */
function seats(...stacks: number[]): Participant[] {
  return stacks.map(
    (balance, seatIndex) =>
      new Participant({
        id: String.fromCharCode(97 + seatIndex),
        seatIndex,
        role: seatIndex === 0 ? ParticipantRole.Host : ParticipantRole.Player,
        displayNameOverride: null,
        balance,
        controller: `holder-${seatIndex}`,
      }),
  );
}

const round = (
  order: Participant[],
  overrides: Partial<ConstructorParameters<typeof BettingRound>[0]> = {},
) =>
  new BettingRound({
    street: Street.Flop,
    order,
    firstToActIndex: 0,
    minimumRaiseSize: 10,
    ...overrides,
  });

/** Settle the actor and move on, as an action that does not raise would. */
const pass = (betting: BettingRound) => {
  betting.settle(betting.actor!.id);
  betting.advance();
};

describe(BettingRound.name, () => {
  describe('construction', () => {
    it('should start on the first seat to act', () => {
      const order = seats(100, 100, 100);

      expect(round(order, { firstToActIndex: 1 }).actor).toBe(order[1]);
    });

    it('should skip a seat that is not active when picking the first actor', () => {
      const order = seats(100, 100, 100);
      order[1].status = ParticipantStatus.Folded;

      expect(round(order, { firstToActIndex: 1 }).actor).toBe(order[2]);
    });

    it('should start closed when nobody can act', () => {
      const order = seats(100, 100);
      order.forEach((seat) => (seat.status = ParticipantStatus.AllIn));

      const betting = round(order);

      expect(betting.closed).toBe(true);
      expect(betting.actor).toBeNull();
    });

    it('should count a forced opening bet as the first raise', () => {
      expect(round(seats(100, 100), { currentBet: 10 }).raiseCount).toBe(1);
      expect(round(seats(100, 100)).raiseCount).toBe(0);
    });

    it('should carry over what was already committed (blinds)', () => {
      const betting = round(seats(100, 100), {
        committed: new Map([['a', 5]]),
      });

      expect(betting.committedBy('a')).toBe(5);
      expect(betting.committedBy('b')).toBe(0);
    });
  });
});
