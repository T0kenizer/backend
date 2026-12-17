import { Migration } from '@mikro-orm/migrations';

export class Migration20261217210409_MultiInstanceRuntimeState extends Migration {
  override async up(): Promise<void> {
    // Existing games have no stored runtime state: drop them all. Seat avatars
    // are owned by their seat, so they are soft-deleted like `setAvatar` does.
    this.addSql(
      `update "files" set "deleted_at" = now() where "deleted_at" is null and "uuid" in (select "avatar_uuid" from "game_participants" where "avatar_uuid" is not null);`,
    );
    this.addSql(`delete from "game_participants";`);
    this.addSql(`delete from "game_sessions";`);

    this.addSql(
      `alter table "game_sessions" add column "runtime_state" jsonb null, add column "updated_at" timestamptz not null default now();`,
    );
    this.addSql(
      `create index "idx_game_sessions_owner_status" on "game_sessions" ("owner_uuid", "status");`,
    );

    this.addSql(
      `alter table "game_participants" add column "updated_at" timestamptz not null default now();`,
    );
    this.addSql(
      `create index "idx_game_participants_claimed_by" on "game_participants" ("claimed_by");`,
    );
  }

  // Reverts the schema only: the deleted games are not restored.
  override async down(): Promise<void> {
    this.addSql(`drop index "idx_game_participants_claimed_by";`);
    this.addSql(`alter table "game_participants" drop column "updated_at";`);

    this.addSql(`drop index "idx_game_sessions_owner_status";`);
    this.addSql(
      `alter table "game_sessions" drop column "runtime_state", drop column "updated_at";`,
    );
  }
}
