import type { EntityManager } from '@mikro-orm/postgresql';

interface FakeEm {
  transactional: jest.Mock<
    Promise<unknown>,
    [(tx: FakeEm) => Promise<unknown>]
  >;
  execute: jest.Mock<Promise<unknown[]>, [string, unknown[]?]>;
  resetTransactionContext: jest.Mock<void, []>;
}

export function fakeTransactionalEm(): FakeEm & EntityManager {
  const em: FakeEm = {
    transactional: jest.fn((cb) => cb(em)),
    execute: jest.fn((sql: string) =>
      Promise.resolve(sql.includes('for update') ? [{ found: 1 }] : []),
    ),
    resetTransactionContext: jest.fn<void, []>(),
  };
  return em as FakeEm & EntityManager;
}
