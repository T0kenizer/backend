import type { Participant } from '@modules/game-core/runtime/participant';
import type { PotState } from '@modules/game-core/runtime/runtime.state';

export class Pot {
  readonly id: string;
  amount: number;
  eligibleParticipants: string[];

  constructor(eligibleParticipants: string[] = []) {
    this.id = crypto.randomUUID();
    this.amount = 0;
    this.eligibleParticipants = [...eligibleParticipants];
  }

  static fromState(state: PotState): Pot {
    const pot = Object.create(Pot.prototype) as Pot;
    Object.assign(pot, {
      id: state.id,
      amount: state.amount,
      eligibleParticipants: [...state.eligibleParticipants],
    });
    return pot;
  }

  toState(): PotState {
    return {
      id: this.id,
      amount: this.amount,
      eligibleParticipants: [...this.eligibleParticipants],
    };
  }

  addContribution(participantId: string, amount: number): void {
    if (amount <= 0) return;
    if (!this.eligibleParticipants.includes(participantId)) {
      this.eligibleParticipants.push(participantId);
    }
    this.amount += amount;
  }

  payOut(winners: Participant[]): void {
    if (winners.length === 0 || this.amount === 0) return;

    const share = Math.floor(this.amount / winners.length);
    const remainder = this.amount - share * winners.length;
    this.amount = 0;
    winners.forEach((winner, index) => {
      winner.balance += share + (index === 0 ? remainder : 0);
    });
  }
}
