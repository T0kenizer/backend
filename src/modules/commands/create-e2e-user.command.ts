import { User } from '@entities/user.entity';
import { CreateRequestContext, MikroORM } from '@mikro-orm/core';
import { ConfigService } from '@modules/config/config.service';
import { UsersService } from '@modules/users/users.service';
import { USER_PLANS } from '@tokenizer/shared/constants/plans.constants';
import { createUserDataSchema } from '@tokenizer/shared/schemas';
import { Plan, UserRole, type UserPlan } from '@tokenizer/shared/types';
import { Command, CommandRunner, Option } from 'nest-commander';

/** Only accounts under this prefix can be touched, so a real user never is. */
export const E2E_USERNAME_PREFIX = 'e2e-';
export const E2E_EMAIL_DOMAIN = 'e2e.tokenizer.local';
/**
 * Every e2e account shares this password. A stored password is a bcrypt hash
 * and cannot be handed back, so the e2e skills rely on this convention to log
 * in. The command refuses to run in production, where it would be a known
 * password on a real database.
 */
export const E2E_PASSWORD = 'E2e-Password-1!';
export const E2E_DEFAULT_USERNAME = 'e2e-host';
/** Line prefix the e2e skills look for among Nest's log lines on stdout. */
export const E2E_OUTPUT_MARKER = 'E2E_USER_JSON ';

interface CreateE2eUserOptions {
  username?: string;
  plan?: UserPlan;
  json?: boolean;
}

export interface E2eUserResult {
  created: boolean;
  restored: boolean;
  passwordReset: boolean;
  planChanged: boolean;
  user: {
    uuid: string;
    username: string;
    email: string;
    plan: UserPlan;
    role: UserRole;
  };
  credentials: { login: string; password: string };
}

@Command({
  name: 'create-e2e-user',
  description:
    'Get or create an e2e test account (username e2e-*) with known credentials. Disabled in production.',
})
export class CreateE2eUserCommand extends CommandRunner {
  constructor(
    private readonly orm: MikroORM,
    private readonly usersService: UsersService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  @Option({
    flags: '-u, --username <username>',
    description: `Username to get or create, starting with "${E2E_USERNAME_PREFIX}". Defaults to ${E2E_DEFAULT_USERNAME}.`,
  })
  parseUsername(value: string): string {
    return value;
  }

  @Option({
    flags: '-p, --plan <plan>',
    description: `Plan of the account (${USER_PLANS.join(', ')}). Defaults to ${Plan.Premium}.`,
  })
  parsePlan(value: string): UserPlan {
    const plans = USER_PLANS as readonly string[];
    if (!plans.includes(value))
      throw new Error(`Invalid plan "${value}". Allowed: ${plans.join(', ')}.`);
    return value as UserPlan;
  }

  @Option({
    flags: '--json',
    description: `Print one machine-readable line prefixed with "${E2E_OUTPUT_MARKER.trim()}".`,
  })
  parseJson(): boolean {
    return true;
  }

  @CreateRequestContext()
  async run(
    _passedParams: string[],
    options: CreateE2eUserOptions = {},
  ): Promise<void> {
    // Checked before anything touches the database.
    if (this.config.get('NODE_ENV') === 'production') {
      console.error('create-e2e-user is disabled in production');
      process.exitCode = 1;
      return;
    }

    try {
      const result = await this.getOrCreate(
        options.username ?? E2E_DEFAULT_USERNAME,
        options.plan ?? Plan.Premium,
      );

      if (options.json) {
        console.log(`${E2E_OUTPUT_MARKER}${JSON.stringify(result)}`);
        return;
      }

      const changes = [
        result.restored && 'restored',
        result.passwordReset && 'password reset',
        result.planChanged && `plan set to ${result.user.plan}`,
      ].filter(Boolean);
      console.log(
        `${result.created ? 'Created' : 'Found'} e2e user "${result.user.username}" ` +
          `(${result.user.plan})${changes.length ? `, ${changes.join(', ')}` : ''}. ` +
          `Login: ${result.credentials.login} / ${result.credentials.password}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to get the e2e user: ${message}`);
      process.exitCode = 1;
    }
  }

  async getOrCreate(username: string, plan: UserPlan): Promise<E2eUserResult> {
    if (!username.startsWith(E2E_USERNAME_PREFIX)) {
      throw new Error(
        `Username "${username}" must start with "${E2E_USERNAME_PREFIX}"`,
      );
    }
    const valid = createUserDataSchema
      .pick({ username: true })
      .safeParse({ username });
    if (!valid.success) {
      throw new Error(
        `Invalid username "${username}": ${valid.error.issues[0]?.message}`,
      );
    }

    const em = this.orm.em;
    // Soft-deleted rows included: their username is still taken in the table.
    const existing = await em.findOne(User, { username }, { filters: false });

    if (!existing) {
      const user = await this.usersService.create({
        username,
        email: `${username}@${E2E_EMAIL_DOMAIN}`,
        password: E2E_PASSWORD,
        role: UserRole.User,
        plan,
        // Confirmed up front: the account logs in without the mail flow.
        confirmedAt: new Date(),
      });
      return this.describe(user, {
        created: true,
        restored: false,
        passwordReset: false,
        planChanged: false,
      });
    }

    const restored = !!existing.deletedAt;
    if (restored) existing.deletedAt = undefined;
    if (!existing.confirmedAt) existing.confirmedAt = new Date();

    // Read through UserPlan: the entity's Opt<> brand hides the enum type.
    const currentPlan: UserPlan = existing.plan;
    const planChanged = currentPlan !== plan;
    if (planChanged) existing.plan = plan;

    await em.flush();

    const accepted = await this.usersService.validateUser(
      username,
      E2E_PASSWORD,
    );
    const passwordReset = !accepted;
    if (passwordReset)
      await this.usersService.updatePassword(existing, E2E_PASSWORD);

    return this.describe(existing, {
      created: false,
      restored,
      passwordReset,
      planChanged,
    });
  }

  private describe(
    user: User,
    flags: Pick<
      E2eUserResult,
      'created' | 'restored' | 'passwordReset' | 'planChanged'
    >,
  ): E2eUserResult {
    return {
      ...flags,
      user: {
        uuid: user.uuid,
        username: user.username,
        email: user.email,
        plan: user.plan,
        role: user.role,
      },
      credentials: { login: user.username, password: E2E_PASSWORD },
    };
  }
}
