export function codeKey(code: string): string {
  return `game_code:${code}`;
}

export function uuidKey(gameUuid: string): string {
  return `game_uuid:${gameUuid}`;
}

export const HOT_GAMES_KEY = 'games:hot';
