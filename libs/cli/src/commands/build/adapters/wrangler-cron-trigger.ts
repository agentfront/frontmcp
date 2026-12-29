// file: libs/cli/src/commands/build/adapters/wrangler-cron-trigger.ts
// Write the Cron Trigger of `deployments[].clock` into a wrangler.toml that declares no triggers.

import { readTables, withoutTrailingLineBreaks, type TomlTable } from './wrangler-durable-objects';
import { parseTomlStringArray } from './wrangler-toml';

/** wrangler.toml declares triggers, and the clock's is not among them. */
export class WranglerCronTriggerError extends Error {
  constructor(cron: string) {
    super(
      `[--target cloudflare] deployments[].clock needs the Cron Trigger "${cron}", and wrangler.toml declares its ` +
        `triggers without it. Add "${cron}" to crons under [triggers], or set deployments[].clock.cron in ` +
        'frontmcp.config to one that is there.',
    );
    this.name = 'WranglerCronTriggerError';
  }
}

/**
 * Add `[triggers] crons` with the clock's expression. A file that has it comes back unchanged.
 *
 * @throws WranglerCronTriggerError when the file declares triggers without it: those are the host's to change.
 */
export function addCronTrigger(content: string, cron: string | undefined): string {
  if (cron === undefined) return content;
  const { preamble, tables } = readTables(content);
  const values = valuesByName(preamble, tables);
  const declared = values.get('triggers.crons') ?? values.get('triggers');
  if (declared !== undefined) {
    if (parseTomlStringArray(declared).includes(cron)) return content;
    throw new WranglerCronTriggerError(cron);
  }
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  return [withoutTrailingLineBreaks(content), '', '[triggers]', `crons = ["${cron}"]`, ''].join(lineEnding);
}

const ENVIRONMENT = /^env\.([^.]+)/;

/** Every table and value of the file by its whole name: `env.a.triggers.crons = []` is also `[env.a.triggers] crons`. */
function valuesByName(preamble: TomlTable['values'], tables: TomlTable[]): TomlTable['values'] {
  const values = new Map(preamble);
  for (const table of tables.filter(({ arrayOfTables }) => !arrayOfTables)) {
    values.set(table.name, '');
    for (const [key, value] of table.values) values.set(`${table.name}.${key}`, value);
  }
  return values;
}

/** Says which environments of the file declare triggers of their own without the clock's, as those replace the others. */
export function environmentsWithoutCron(content: string, cron: string | undefined): string[] {
  if (cron === undefined) return [];
  const { preamble, tables } = readTables(content);
  const values = valuesByName(preamble, tables);
  const names = new Set([...values.keys()].flatMap((name) => ENVIRONMENT.exec(name)?.[1] ?? []));
  const withoutCron = [...names].filter((name) => {
    const declared = values.get(`env.${name}.triggers.crons`) ?? values.get(`env.${name}.triggers`);
    return declared !== undefined && !parseTomlStringArray(declared).includes(cron);
  });
  return withoutCron.map(
    (name) =>
      `[--target cloudflare] The environment "${name}" of wrangler.toml declares its triggers without "${cron}", so ` +
      'nothing calls the clock (deployments[].clock) there. Add it to the crons of that environment.',
  );
}
