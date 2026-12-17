import type { SeatInit } from '@modules/game-core/game-core.types';
import { defaultConfigFor } from '@modules/game-core/game-modes';
import { GameRuntimeService } from '@modules/game-core/game-runtime.service';
import type { RuntimeSnapshot } from '@modules/game-core/game-runtime.snapshot';
import {
  RUNTIME_STATE_FORMAT,
  type GameSessionState,
} from '@modules/game-core/runtime/runtime.state';
import {
  GameMode,
  HandStatus,
  ParticipantRole,
  PokerAction,
  RoundStatus,
  type GameConfig,
  type SandboxGameConfig,
} from '@tokenizer/shared/types';

const GAME_ID = '11111111-1111-4111-8111-111111111111';
const HOST_UUID = '22222222-2222-4222-8222-222222222222';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nobodyConnected = () => false;

function seats(balances: number[]): SeatInit[] {
  return balances.map((balance, seatIndex) => ({
    id: crypto.randomUUID(),
    seatIndex,
    role: seatIndex === 0 ? ParticipantRole.Host : ParticipantRole.Player,
    displayNameOverride: null,
    balance,
    controller: seatIndex === 0 ? HOST_UUID : `anon:${seatIndex}`,
  }));
}

/** Export, go through JSON as Redis would, and load it back. */
function roundTrip(runtime: GameRuntimeService): void {
  const stored = JSON.stringify(runtime.exportState(GAME_ID));
  runtime.disposeSession(GAME_ID);
  expect(runtime.importState(JSON.parse(stored) as GameSessionState)).toBe(
    true,
  );
}

/**
 * The snapshot with the ids the engine mints on the fly (hands, pots, events,
 * actions) and the timestamps masked, so two tables dealt the same way compare
 * equal. Seat ids are kept: they are the same on both tables.
 */
function normalized(snapshot: RuntimeSnapshot, seatIds: Set<string>): unknown {
  return JSON.parse(JSON.stringify(snapshot), (key, value: unknown) => {
    if (key === 'timestamp') return '<time>';
    if (typeof value === 'string' && UUID.test(value) && !seatIds.has(value)) {
      return value === GAME_ID ? value : '<minted>';
    }
    return value;
  }) as unknown;
}

/**
 * Plays the same table twice, side by side: one stays in memory the whole way,
 * the other is stored and restored after every single step. Every snapshot of
 * the restored one must match the live one, and so must the outcome.
 */
function twinTables(config: GameConfig, balances: number[]) {
  const initial = seats(balances);
  const seatIds = new Set(initial.map((seat) => seat.id));
  const live = new GameRuntimeService();
  const stored = new GameRuntimeService();
  live.registerSession(GAME_ID, config, HOST_UUID, structuredClone(initial));
  stored.registerSession(GAME_ID, config, HOST_UUID, structuredClone(initial));

  const step = <T>(fn: (runtime: GameRuntimeService) => T): T => {
    const result = fn(live);
    fn(stored);
    roundTrip(stored);
    expect(normalized(stored.snapshot(GAME_ID), seatIds)).toEqual(
      normalized(live.snapshot(GAME_ID), seatIds),
    );
    return result;
  };

  return { live, stored, step, seatIds: [...seatIds] };
}

describe('runtime state (store and restore)', () => {
  it('stamps the format it was written in, and refuses any other', () => {
    const runtime = new GameRuntimeService();
    runtime.registerSession(
      GAME_ID,
      defaultConfigFor(GameMode.Poker),
      HOST_UUID,
      seats([1000, 1000]),
    );
    const state = runtime.exportState(GAME_ID);
    expect(state.format).toBe(RUNTIME_STATE_FORMAT);

    runtime.disposeSession(GAME_ID);
    expect(
      runtime.importState({ ...state, format: 999 as typeof state.format }),
    ).toBe(false);
    expect(runtime.hasSession(GAME_ID)).toBe(false);
  });

  it('plays poker hands identically when restored between every action', () => {
    // A short stack forces an all-in and a side pot; raises close the
    // re-raise option for some seats, the button moves between hands.
    const { live, stored, step, seatIds } = twinTables(
      defaultConfigFor(GameMode.Poker),
      [1000, 250, 1000, 1000],
    );
    const preference = [
      PokerAction.Call,
      PokerAction.Raise,
      PokerAction.Check,
      PokerAction.Call,
      PokerAction.Check,
      PokerAction.Fold,
    ];

    for (let handNumber = 0; handNumber < 5; handNumber++) {
      if (live.isDecided(GAME_ID)) break;
      step((runtime) => runtime.startHand(GAME_ID));

      for (let turn = 0; turn < 40; turn++) {
        const snapshot = live.snapshot(GAME_ID);
        if (snapshot.mode !== GameMode.Poker || !snapshot.currentHand) break;
        const hand = snapshot.currentHand;

        if (hand.status === HandStatus.Showdown) {
          step((runtime) =>
            runtime.declareWinners(
              GAME_ID,
              hand.pots.map((pot, index) => ({
                potId:
                  runtime === live
                    ? pot.id
                    : (stored.snapshot(GAME_ID) as typeof snapshot).currentHand!
                        .pots[index].id,
                // Spread the chips around so the table lasts several hands.
                winnerParticipantIds: [
                  pot.eligibleParticipants[
                    handNumber % pot.eligibleParticipants.length
                  ],
                ],
              })),
            ),
          );
          break;
        }
        if (hand.status === HandStatus.Settled) break;

        const actor = hand.betting.activeParticipant!;
        // Rotate the preference so the table sees a mix of moves.
        const order = [
          ...preference.slice(turn % preference.length),
          ...preference.slice(0, turn % preference.length),
        ];
        const legal = hand.betting.legalActions;
        const pick =
          order
            .map((action) => legal.find((entry) => entry.action === action))
            .find((entry) => entry !== undefined) ?? legal[0];

        step((runtime) =>
          runtime.submitAction(
            GAME_ID,
            actor,
            { action: pick.action, amount: pick.min },
            nobodyConnected,
          ),
        );
      }
    }

    const total = (runtime: GameRuntimeService) =>
      runtime
        .snapshot(GAME_ID)
        .participants.reduce((sum, seat) => sum + seat.balance, 0);
    expect(total(stored)).toBe(3250);
    expect(stored.snapshot(GAME_ID).dealsPlayed).toBeGreaterThan(1);
    expect(seatIds).toHaveLength(4);
  });

  it('keeps the hand going across a restore taken mid-street', () => {
    const { live, stored, step } = twinTables(
      defaultConfigFor(GameMode.Poker),
      [1000, 1000, 1000],
    );
    step((runtime) => runtime.startHand(GAME_ID));

    const actor = () => {
      const snapshot = stored.snapshot(GAME_ID);
      return snapshot.mode === GameMode.Poker
        ? snapshot.currentHand!.betting.activeParticipant!
        : '';
    };
    // A raise, then a call: whoever is left to act must still be asked.
    const raiser = actor();
    step((runtime) =>
      runtime.submitAction(
        GAME_ID,
        raiser,
        { action: PokerAction.Raise, amount: 100 },
        nobodyConnected,
      ),
    );
    const caller = actor();
    step((runtime) =>
      runtime.submitAction(
        GAME_ID,
        caller,
        { action: PokerAction.Call },
        nobodyConnected,
      ),
    );

    expect(actor()).not.toBe(raiser);
    expect(actor()).not.toBe(caller);
    expect(stored.snapshot(GAME_ID).participants).toEqual(
      live.snapshot(GAME_ID).participants,
    );
  });

  it('plays a sandbox round identically when restored between every action', () => {
    const config = defaultConfigFor(GameMode.Free) as SandboxGameConfig;
    const { live, stored, step } = twinTables(config, [500, 500, 500]);

    step((runtime) => runtime.startRound(GAME_ID));

    const moves = ['raise', 'call', 'fold', 'check', 'call'];
    for (const definitionId of moves) {
      const snapshot = live.snapshot(GAME_ID);
      if (
        snapshot.mode !== GameMode.Free ||
        snapshot.currentRound?.status !== RoundStatus.InProgress
      ) {
        break;
      }
      const actor = snapshot.currentRound.turn.activeParticipant;
      step((runtime) =>
        runtime.submitAction(
          GAME_ID,
          actor,
          { definitionId, amount: definitionId === 'check' ? undefined : 20 },
          nobodyConnected,
        ),
      );
    }

    const snapshot = stored.snapshot(GAME_ID);
    if (snapshot.mode !== GameMode.Free) throw new Error('Expected sandbox');
    const winner = snapshot.participants[0].id;
    step((runtime) => runtime.resolveRound(GAME_ID, [winner]));

    const total = stored
      .snapshot(GAME_ID)
      .participants.reduce((sum, seat) => sum + seat.balance, 0);
    expect(total).toBe(1500);
    expect(live.snapshot(GAME_ID).dealsPlayed).toBe(1);
  });

  it('shares each seat between the session and the hand once restored', () => {
    const runtime = new GameRuntimeService();
    const initial = seats([1000, 1000]);
    runtime.registerSession(
      GAME_ID,
      defaultConfigFor(GameMode.Poker),
      HOST_UUID,
      initial,
    );
    runtime.startHand(GAME_ID);
    roundTrip(runtime);

    const snapshot = runtime.snapshot(GAME_ID);
    if (snapshot.mode !== GameMode.Poker) throw new Error('Expected poker');
    const actor = snapshot.currentHand!.betting.activeParticipant!;
    const before = snapshot.participants.find((p) => p.id === actor)!.balance;

    runtime.submitAction(
      GAME_ID,
      actor,
      { action: PokerAction.Call },
      nobodyConnected,
    );

    // The chips the hand took must come off the seat the session holds.
    const after = runtime
      .snapshot(GAME_ID)
      .participants.find((p) => p.id === actor)!.balance;
    expect(after).toBeLessThan(before);
  });
});
