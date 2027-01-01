// file: plugins/plugin-codecall/src/providers/unhandled-rejections.ts

import { getEnv, readFileSync } from '@frontmcp/utils';

const FLAG = '--unhandled-rejections';
/** The flag that names a Node configuration file; Node 24.24 and later write it as the second in `execArgv`. */
const CONFIG_FILE_FLAGS = ['--experimental-config-file', '--config-file'];
/** Names the configuration file by its default name; later versions of Node 24 write it as one of the flags above. */
const DEFAULT_CONFIG_FILE_FLAG = '--experimental-default-config-file';
const DEFAULT_CONFIG_FILE = 'node.config.json';

/** The last value the flag is given in these arguments: `--flag=value`, or `--flag value`, with `_` read as `-`. */
function lastModeIn(args: readonly string[]): string | undefined {
  let mode: string | undefined;
  for (const [index, arg] of args.entries()) {
    const [name, ...value] = arg.split('=');
    if (name.replaceAll('_', '-') === FLAG) mode = value.length > 0 ? value.join('=') : args[index + 1];
  }
  return mode;
}

/** The arguments in `NODE_OPTIONS`, split as Node does: a space in double quotes is text, and so is what follows a `\` there. */
function argumentsIn(nodeOptions: string): string[] {
  const args: string[] = [];
  let isQuoted = false;
  let startsNext = true;
  for (let index = 0; index < nodeOptions.length; index++) {
    let char = nodeOptions[index];
    if (char === '\\' && isQuoted) {
      char = nodeOptions[++index] ?? '';
    } else if (char === ' ' && !isQuoted) {
      startsNext = true;
      continue;
    } else if (char === '"') {
      isQuoted = !isQuoted;
      continue;
    }
    if (startsNext) args.push(char);
    else args[args.length - 1] += char;
    startsNext = false;
  }
  return args;
}

/**
 * The Node configuration file these arguments name, relative to the folder the process started in: `--flag=file` or
 * `--flag file`, and the default one only when none is named. Node reads these flags as written, with no `_` for a `-`.
 */
function configFileIn(args: readonly string[]): string | undefined {
  const named = args.flatMap((arg, index) => {
    const [flag, ...value] = arg.split('=');
    if (!CONFIG_FILE_FLAGS.includes(flag)) return [];
    return (value.length > 0 ? value.join('=') : args[index + 1]) ?? [];
  });
  return named.at(-1) ?? (args.includes(DEFAULT_CONFIG_FILE_FLAG) ? DEFAULT_CONFIG_FILE : undefined);
}

/** The mode a Node configuration file sets; `undefined` where it sets none, or cannot be read any more. */
function modeInConfigFile(file: string | undefined): string | undefined {
  if (file === undefined) return undefined;
  try {
    const config = JSON.parse(readFileSync(file)) as { nodeOptions?: Record<string, unknown> } | null;
    const mode = config?.nodeOptions?.[FLAG.slice('--'.length)];
    return typeof mode === 'string' ? mode : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What Node does with a rejected promise nobody handles, as its `--unhandled-rejections` flag sets it: on the command
 * line, else in `NODE_OPTIONS` as the process has it now, else in the Node configuration file the command line names;
 * `undefined` when none has it.
 */
export function unhandledRejectionsMode(
  execArgv: readonly string[] = (globalThis as { process?: Partial<NodeJS.Process> }).process?.execArgv ?? [],
  nodeOptions: string = getEnv('NODE_OPTIONS', ''),
): string | undefined {
  return lastModeIn(execArgv) ?? lastModeIn(argumentsIn(nodeOptions)) ?? modeInConfigFile(configFileIn(execArgv));
}
