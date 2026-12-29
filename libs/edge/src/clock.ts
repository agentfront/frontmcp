import { type ServerClockOptions } from '@frontmcp/sdk';

/** How often the clock ticks unless its options say otherwise: every minute. */
export const DEFAULT_CLOCK_CRON = '* * * * *';

/** The clock of a Worker: a Cron Trigger that starts the work no request starts. */
export interface EdgeClockOptions extends ServerClockOptions {
  /** The expression of the clock's Cron Trigger, as in `[triggers] crons` of `wrangler.toml`. @default '* * * * *' */
  cron?: string;
}
