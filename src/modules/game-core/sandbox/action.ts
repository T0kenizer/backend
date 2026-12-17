import type { ActionState } from '@modules/game-core/runtime/runtime.state';

export interface ActionParams {
  participantId: string;
  definitionId: string;
  amount?: number;
}

export class Action {
  readonly id: string;
  readonly participantId: string;
  readonly definitionId: string;
  readonly amount?: number;
  readonly timestamp: Date;

  constructor(params: ActionParams) {
    this.id = crypto.randomUUID();
    this.participantId = params.participantId;
    this.definitionId = params.definitionId;
    this.amount = params.amount;
    this.timestamp = new Date();
    Object.freeze(this);
  }

  static fromState(state: ActionState): Action {
    const action = Object.create(Action.prototype) as Action;
    Object.assign(action, {
      id: state.id,
      participantId: state.participantId,
      definitionId: state.definitionId,
      amount: state.amount,
      timestamp: new Date(state.timestamp),
    });
    return Object.freeze(action);
  }

  toState(): ActionState {
    return {
      id: this.id,
      participantId: this.participantId,
      definitionId: this.definitionId,
      amount: this.amount,
      timestamp: this.timestamp.toISOString(),
    };
  }
}
