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

/** The raw value of the crons that `[prefix.triggers]`, or a `triggers` key of the `values` it stands in, declares. */
function declaredCrons(tables: TomlTable[], values: TomlTable['values'], prefix = ''): string | undefined {
  const triggers = tables.find((table) => table.name === `${prefix}triggers`);
  if (triggers) return triggers.values.get('crons') ?? '';
  return values.get('triggers.crons') ?? values.get('triggers');
}

/**
 * Add `[triggers] crons` with the clock's expression. A file that has it comes back unchanged.
 *
 * @throws WranglerCronTriggerError when the file declares triggers without it: those are the host's to change.
 */
export function addCronTrigger(content: string, cron: string | undefined): string {
  if (cron === undefined) return content;
  const { preamble, tables } = readTables(content);
  const declared = declaredCrons(tables, preamble);
  if (declared !== undefined) {
    if (parseTomlStringArray(declared).includes(cron)) return content;
    throw new WranglerCronTriggerError(cron);
  }
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  return [withoutTrailingLineBreaks(content), '', '[triggers]', `crons = ["${cron}"]`, ''].join(lineEnding);
}

const ENVIRONMENT = /^env\.([^.]+)/;

/** Says which environments of the file declare triggers of their own without the clock's, as those replace the others. */
export function environmentsWithoutCron(content: string, cron: string | undefined): string[] {
  if (cron === undefined) return [];
  const { tables } = readTables(content);
  const names = new Set(tables.flatMap(({ name }) => ENVIRONMENT.exec(name)?.[1] ?? []));
  const withoutCron = [...names].filter((name) => {
    const own = tables.find((table) => table.name === `env.${name}`);
    const declared = declaredCrons(tables, own?.values ?? new Map(), `env.${name}.`);
    return declared !== undefined && !parseTomlStringArray(declared).includes(cron);
  });
  return withoutCron.map(
    (name) =>
      `[--target cloudflare] The environment "${name}" of wrangler.toml declares its triggers without "${cron}", so ` +
      'nothing calls the clock (deployments[].clock) there. Add it to the crons of that environment.',
  );
}
