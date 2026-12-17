import type { HandEventState } from '@modules/game-core/runtime/runtime.state';
import { HandEventType, Street } from '@tokenizer/shared/types';

export interface HandEventParams {
  participantId: Nullable<string>;
  type: HandEventType;
  street: Street;
  amount?: number;
}

export class HandEvent {
  readonly id: string;
  readonly participantId: Nullable<string>;
  readonly type: HandEventType;
  readonly street: Street;
  readonly amount?: number;
  readonly timestamp: Date;

  constructor(params: HandEventParams) {
    this.id = crypto.randomUUID();
    this.participantId = params.participantId;
    this.type = params.type;
    this.street = params.street;
    this.amount = params.amount;
    this.timestamp = new Date();
    Object.freeze(this);
  }

  static fromState(state: HandEventState): HandEvent {
    const event = Object.create(HandEvent.prototype) as HandEvent;
    Object.assign(event, {
      id: state.id,
      participantId: state.participantId,
      type: state.type,
      street: state.street,
      amount: state.amount,
      timestamp: new Date(state.timestamp),
    });
    return Object.freeze(event);
  }

  toState(): HandEventState {
    return {
      id: this.id,
      participantId: this.participantId,
      type: this.type,
      street: this.street,
      amount: this.amount,
      timestamp: this.timestamp.toISOString(),
    };
  }
}
