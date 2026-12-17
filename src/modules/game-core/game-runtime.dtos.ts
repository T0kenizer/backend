import {
  abandonGameSessionResponseSchema,
  claimSeatDataSchema,
  claimSeatResponseSchema,
  closeGameSessionResponseSchema,
  createGameSessionDataSchema,
  createGameSessionResponseSchema,
  declareWinnersDataSchema,
  declareWinnersResponseSchema,
  joinByCodeDataSchema,
  joinByCodeResponseSchema,
  listGameModesResponseSchema,
  listMyGamesQuerySchema,
  listMyGamesResponseSchema,
  resolveRoundDataSchema,
  resolveRoundResponseSchema,
  retrieveGameSessionResponseSchema,
  retrieveRoomByCodeResponseSchema,
  startHandResponseSchema,
  startRoundResponseSchema,
  submitActionDataSchema,
  submitActionResponseSchema,
  updateSeatDataSchema,
  updateSeatResponseSchema,
} from '@tokenizer/shared/schemas';
import { createZodDto } from 'nestjs-zod';
import type { z } from 'zod';

const unionDto = (schema: z.ZodType) =>
  createZodDto(schema as unknown as z.ZodObject<z.ZodRawShape>);

/** Create Game Session DTOs */

export class CreateGameSessionData extends createZodDto(
  createGameSessionDataSchema,
) {}
export class CreateGameSessionResponse extends unionDto(
  createGameSessionResponseSchema,
) {}

/** List Game Modes DTOs */

export class ListGameModesResponse extends createZodDto(
  listGameModesResponseSchema,
) {}

/** Join By Code DTOs */

export class JoinByCodeData extends createZodDto(joinByCodeDataSchema) {}
export class JoinByCodeResponse extends createZodDto(
  joinByCodeResponseSchema,
) {}

/** Retrieve Room By Code DTOs */

export class RetrieveRoomByCodeResponse extends createZodDto(
  retrieveRoomByCodeResponseSchema,
) {}

/** Retrieve Game Session DTOs */

export class RetrieveGameSessionResponse extends unionDto(
  retrieveGameSessionResponseSchema,
) {}

/** Claim Seat DTOs */

export class ClaimSeatData extends createZodDto(claimSeatDataSchema) {}
export class ClaimSeatResponse extends unionDto(claimSeatResponseSchema) {}

/** Update Seat DTOs */

export class UpdateSeatData extends createZodDto(updateSeatDataSchema) {}
export class UpdateSeatResponse extends unionDto(updateSeatResponseSchema) {}

/** Start Hand DTOs */

export class StartHandResponse extends unionDto(startHandResponseSchema) {}

/** Start Round DTOs */

export class StartRoundResponse extends unionDto(startRoundResponseSchema) {}

/** Submit Action DTOs */

export class SubmitActionData extends createZodDto(submitActionDataSchema) {}
export class SubmitActionResponse extends unionDto(
  submitActionResponseSchema,
) {}

/** Declare Winners DTOs */

export class DeclareWinnersData extends createZodDto(
  declareWinnersDataSchema,
) {}
export class DeclareWinnersResponse extends unionDto(
  declareWinnersResponseSchema,
) {}

/** Resolve Round DTOs */

export class ResolveRoundData extends createZodDto(resolveRoundDataSchema) {}
export class ResolveRoundResponse extends unionDto(
  resolveRoundResponseSchema,
) {}

/** Close Game Session DTOs */

export class CloseGameSessionResponse extends unionDto(
  closeGameSessionResponseSchema,
) {}

/** List My Games DTOs */

export class ListMyGamesQuery extends createZodDto(listMyGamesQuerySchema) {}
export class ListMyGamesResponse extends createZodDto(
  listMyGamesResponseSchema,
) {}

/** Abandon Game Session DTOs */

export class AbandonGameSessionResponse extends createZodDto(
  abandonGameSessionResponseSchema,
) {}
