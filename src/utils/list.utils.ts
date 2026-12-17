import {
  type EntityKey,
  QueryOrder,
  type QueryOrderMap,
} from '@mikro-orm/core';
import { type ListSort, SortOrder } from '@tokenizer/shared/types';

export type SortColumns<S extends string, E> = Readonly<
  Record<S, EntityKey<E>>
>;

export interface SortQuery<S extends string> {
  sort?: S;
  order: SortOrder;
}

export function orderByOf<E, S extends string>(
  query: SortQuery<S>,
  columns: SortColumns<S, E>,
  fallback: ListSort<S>,
  tiebreaker = 'uuid' as EntityKey<E>,
): QueryOrderMap<E>[] {
  const { sort, order } = query.sort
    ? { sort: query.sort, order: query.order }
    : fallback;
  const column = columns[sort];
  const direction =
    order === SortOrder.Desc
      ? QueryOrder.DESC_NULLS_LAST
      : QueryOrder.ASC_NULLS_LAST;

  const orderBy = [{ [column]: direction } as QueryOrderMap<E>];
  if (column !== tiebreaker) {
    orderBy.push({ [tiebreaker]: QueryOrder.ASC } as QueryOrderMap<E>);
  }
  return orderBy;
}
