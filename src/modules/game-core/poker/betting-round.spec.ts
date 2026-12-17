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

  describe('turn order', () => {
    it('should go round the table and close once everyone has acted', () => {
      const order = seats(100, 100, 100);
      const betting = round(order);

      pass(betting);
      expect(betting.actor).toBe(order[1]);
      pass(betting);
      expect(betting.actor).toBe(order[2]);
      pass(betting);

      expect(betting.closed).toBe(true);
    });

    it('should wrap around from the last seat', () => {
      const order = seats(100, 100, 100);
      const betting = round(order, { firstToActIndex: 2 });

      pass(betting);

      expect(betting.actor).toBe(order[0]);
    });

    it('should skip a seat that folded mid-round', () => {
      const order = seats(100, 100, 100);
      const betting = round(order);

      order[1].status = ParticipantStatus.Folded;
      betting.retire(order[1].id);
      pass(betting);

      expect(betting.actor).toBe(order[2]);
    });

    it('should preview the next actor without moving', () => {
      const order = seats(100, 100, 100);
      const betting = round(order);

      expect(betting.nextActor).toBe(order[1]);
      expect(betting.actor).toBe(order[0]);
    });

    it('should preview nobody when the actor is the last one owed', () => {
      const order = seats(100, 100);
      const betting = round(order);
      betting.settle('b');

      expect(betting.nextActor).toBeNull();
    });

    it('should stop on close and ignore later advances', () => {
      const betting = round(seats(100, 100));

      betting.close();
      betting.advance();

      expect(betting.closed).toBe(true);
      expect(betting.nextActor).toBeNull();
    });
  });

  describe('commit', () => {
    it('should move chips from the stack to the round, up to the total', () => {
      const order = seats(100, 100);
      const betting = round(order);

      expect(betting.commit(order[0], 30)).toBe(30);
      expect(betting.commit(order[0], 50)).toBe(20);

      expect(order[0].balance).toBe(50);
      expect(betting.committedBy('a')).toBe(50);
    });

    it('should not move anything when the total is already reached', () => {
      const order = seats(100, 100);
      const betting = round(order);
      betting.commit(order[0], 40);

      expect(betting.commit(order[0], 20)).toBe(0);
      expect(order[0].balance).toBe(60);
    });

    it('should cap at the stack and mark the seat all in', () => {
      const order = seats(25, 100);
      const betting = round(order);

      expect(betting.commit(order[0], 100)).toBe(25);

      expect(order[0].balance).toBe(0);
      expect(order[0].status).toBe(ParticipantStatus.AllIn);
      expect(betting.committedBy('a')).toBe(25);
    });
  });
});
