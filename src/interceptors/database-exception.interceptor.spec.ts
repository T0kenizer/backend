import { FieldConflictException } from '@/exceptions/field.exceptions';
import { DatabaseExceptionInterceptor } from '@/interceptors/database-exception.interceptor';
import { UniqueConstraintViolationException } from '@mikro-orm/core';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';

const run = (handler: CallHandler<unknown>) =>
  lastValueFrom(
    new DatabaseExceptionInterceptor().intercept(
      {} as ExecutionContext,
      handler,
    ),
  );

const failingWith = (error: unknown): CallHandler<unknown> => ({
  handle: () => throwError(() => error),
});

const uniqueViolation = (detail: string) =>
  new UniqueConstraintViolationException(
    new Error(
      `insert into "user" ... - duplicate key value violates unique constraint "user_username_unique"\n${detail}`,
    ),
  );

/** Run the handler and return what it threw. */
const thrownBy = async (handler: CallHandler<unknown>) => {
  try {
    await run(handler);
  } catch (error) {
    return error;
  }
  throw new Error('expected the handler to throw');
};

describe(DatabaseExceptionInterceptor.name, () => {
  it('should pass a successful response through untouched', async () => {
    await expect(run({ handle: () => of({ ok: true }) })).resolves.toEqual({
      ok: true,
    });
  });

  it('should rethrow any other error as is', async () => {
    const error = new Error('boom');

    await expect(thrownBy(failingWith(error))).resolves.toBe(error);
  });

  it('should map a unique violation to a field-level 409', async () => {
    const error = await thrownBy(
      failingWith(uniqueViolation('Key (username)=(player) already exists.')),
    );

    expect(error).toBeInstanceOf(FieldConflictException);
    expect((error as FieldConflictException).getStatus()).toBe(409);
    expect((error as FieldConflictException).getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'This username is already in use',
      fields: { username: 'This username is already in use' },
    });
  });

  it('should camelCase snake_case column names', async () => {
    const error = (await thrownBy(
      failingWith(uniqueViolation('Key (google_id)=(123) already exists.')),
    )) as FieldConflictException;

    expect(error.getResponse()).toMatchObject({
      fields: { googleId: 'This googleId is already in use' },
    });
  });

  it('should report every column of a composite key', async () => {
    const error = (await thrownBy(
      failingWith(
        uniqueViolation('Key (bucket_name, object_key)=(b, k) already exists.'),
      ),
    )) as FieldConflictException;

    expect(error.getResponse()).toMatchObject({
      fields: {
        bucketName: 'This bucketName is already in use',
        objectKey: 'This objectKey is already in use',
      },
    });
  });

  it('should fall back to a generic 409 when the column is unknown', async () => {
    const error = (await thrownBy(
      failingWith(uniqueViolation('no detail line')),
    )) as FieldConflictException;

    expect(error).toBeInstanceOf(FieldConflictException);
    expect(error.getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'Resource already exists',
      fields: {},
    });
  });

  it('should never leak the SQL statement in the response', async () => {
    const error = (await thrownBy(
      failingWith(uniqueViolation('Key (email)=(a@b.c) already exists.')),
    )) as FieldConflictException;

    expect(JSON.stringify(error.getResponse())).not.toMatch(/insert into/i);
  });
});
