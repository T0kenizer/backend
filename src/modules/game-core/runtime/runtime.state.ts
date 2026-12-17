import type { InterruptionClaim } from '@modules/game-core/sandbox/turn-state';
import type {
  GameConfig,
  GameSessionStatus,
  HandEventType,
  HandResolution,
  HandStatus,
  ParticipantRole,
  ParticipantStatus,
  PokerGameConfig,
  RoundStatus,
  SandboxGameConfig,
  Street,
} from '@tokenizer/shared/types';

export const RUNTIME_STATE_FORMAT = 1;

export interface ParticipantState {
  id: string;
  seatIndex: number;
  role: ParticipantRole;
  displayNameOverride: Nullable<string>;
  balance: number;
  status: ParticipantStatus;
  controller: Nullable<string>;
}

export interface HandEventState {
  id: string;
  participantId: Nullable<string>;
  type: HandEventType;
  street: Street;
  amount?: number;
  timestamp: string;
}

export interface BettingRoundState {
  street: Street;
  currentBet: number;
  lastRaiseSize: number;
  raiseCount: number;
  committed: [string, number][];
  actorIndex: Nullable<number>;
  toAct: string[];
  raisingClosed: string[];
}

export interface HandState {
  id: string;
  handNumber: number;
  status: HandStatus;
  street: Street;
  order: string[];
  dealerIndex: number;
  smallBlindId: string;
  bigBlindId: string;
  contributions: [string, number][];
  events: HandEventState[];
  betting: BettingRoundState;
  resolution: Nullable<HandResolution>;
  potIds: string[];
}

export interface ActionState {
  id: string;
  participantId: string;
  definitionId: string;
  amount?: number;
  timestamp: string;
}

export interface PotState {
  id: string;
  amount: number;
  eligibleParticipants: string[];
}

export type InterruptionClaimState = Omit<InterruptionClaim, 'claimedAt'> & {
  claimedAt: string;
};

export interface TurnStateState {
  activeParticipant: string;
  interruptionOpen: boolean;
  pendingClaims: InterruptionClaimState[];
  participants: string[];
}

export interface RoundState {
  id: string;
  status: RoundStatus;
  pots: PotState[];
  turnState: TurnStateState;
  actionLog: ActionState[];
  participants: string[];
}

interface BaseSessionState<TConfig extends GameConfig> {
  format: typeof RUNTIME_STATE_FORMAT;
  id: string;
  status: GameSessionStatus;
  config: TConfig;
  ownerUuid: string;
  participants: ParticipantState[];
}

export interface PokerSessionState extends BaseSessionState<PokerGameConfig> {
  currentHand: Nullable<HandState>;
  handsPlayed: number;
  lastButtonSeatIndex: Nullable<number>;
}

export interface SandboxSessionState extends BaseSessionState<SandboxGameConfig> {
  currentRound: Nullable<RoundState>;
  roundsPlayed: number;
}

export type GameSessionState = PokerSessionState | SandboxSessionState;

export function seatsById<T extends { id: string }>(
  seats: ReadonlyMap<string, T>,
  ids: readonly string[],
): T[] {
  return ids.map((id) => {
    const seat = seats.get(id);
    if (!seat) {
      throw new Error(`Stored runtime state names an unknown seat "${id}"`);
    }
    return seat;
  });
}
