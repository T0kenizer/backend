import { QueryOrder } from '@mikro-orm/core';
import { SortOrder } from '@tokenizer/shared/types';
import { orderByOf, type SortColumns } from '@utils/list.utils';

interface Row {
  uuid: string;
  name: string;
  closedAt: Nullable<Date>;
}
type Field = 'name' | 'closedAt' | 'id';

const COLUMNS: SortColumns<Field, Row> = {
  name: 'name',
  closedAt: 'closedAt',
  id: 'uuid',
};
const FALLBACK = { sort: 'closedAt', order: SortOrder.Desc } as const;

describe('orderByOf', () => {
  it('sorts on the column behind the field, then on the primary key', () => {
    expect(
      orderByOf<Row, Field>(
        { sort: 'name', order: SortOrder.Asc },
        COLUMNS,
        FALLBACK,
      ),
    ).toEqual([{ name: QueryOrder.ASC_NULLS_LAST }, { uuid: QueryOrder.ASC }]);
  });

  it('keeps empty values last when descending', () => {
    expect(
      orderByOf<Row, Field>(
        { sort: 'name', order: SortOrder.Desc },
        COLUMNS,
        FALLBACK,
      ),
    ).toEqual([{ name: QueryOrder.DESC_NULLS_LAST }, { uuid: QueryOrder.ASC }]);
  });

  it("falls back on the list's default order, ignoring a lone `order`", () => {
    expect(
      orderByOf<Row, Field>({ order: SortOrder.Asc }, COLUMNS, FALLBACK),
    ).toEqual([
      { closedAt: QueryOrder.DESC_NULLS_LAST },
      { uuid: QueryOrder.ASC },
    ]);
  });

  it('does not repeat the tiebreaker when it is the sorted column', () => {
    expect(
      orderByOf<Row, Field>(
        { sort: 'id', order: SortOrder.Desc },
        COLUMNS,
        FALLBACK,
      ),
    ).toEqual([{ uuid: QueryOrder.DESC_NULLS_LAST }]);
  });
});
