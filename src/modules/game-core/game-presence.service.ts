import { Injectable, Logger } from '@nestjs/common';
import { GameServerEvent } from '@tokenizer/shared/types';
import type { Server, Socket } from 'socket.io';

export function gameRoom(gameUuid: string): string {
  return `game:${gameUuid}`;
}

export interface GameSocketState {
  gameUuid?: string;
  participantId?: string;
}

@Injectable()
export class GamePresenceService {
  private readonly logger = new Logger(GamePresenceService.name);
  private server: Nullable<Server> = null;

  public bind(server: Server): void {
    this.server = server;
  }

  public async connectedParticipants(gameUuid: string): Promise<Set<string>> {
    const connected = new Set<string>();
    if (!this.server) return connected;

    const sockets = await this.server.in(gameRoom(gameUuid)).fetchSockets();
    for (const socket of sockets) {
      const participantId = (socket.data as Optional<GameSocketState>)
        ?.participantId;
      if (participantId) connected.add(participantId);
    }
    return connected;
  }

  public async isRoomEmpty(gameUuid: string): Promise<boolean> {
    return (await this.connectedParticipants(gameUuid)).size === 0;
  }

  public async isParticipantConnected(
    gameUuid: string,
    participantId: string,
  ): Promise<boolean> {
    return (await this.connectedParticipants(gameUuid)).has(participantId);
  }

  public async attach(
    client: Socket,
    gameUuid: string,
    participantId: string,
  ): Promise<void> {
    const state = client.data as GameSocketState;
    state.gameUuid = gameUuid;
    state.participantId = participantId;
    await client.join(gameRoom(gameUuid));
  }

  public async spectate(client: Socket, gameUuid: string): Promise<void> {
    const state = client.data as GameSocketState;
    state.gameUuid = gameUuid;
    delete state.participantId;
    await client.join(gameRoom(gameUuid));
  }

  public stateOf(client: Socket): GameSocketState {
    return client.data as GameSocketState;
  }

  public broadcast(
    gameUuid: string,
    event: GameServerEvent,
    payload: unknown,
  ): void {
    this.server?.to(gameRoom(gameUuid)).emit(event, payload);
  }

  public closeRoom(gameUuid: string): void {
    this.server?.in(gameRoom(gameUuid)).disconnectSockets(true);
    this.logger.log(`Socket room for ${gameUuid} closed`);
  }
}
