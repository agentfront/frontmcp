/** Asks before `frontmcp install` runs code that comes with the package it installs: its build, or install scripts. */

import { type ParsedArgs } from '../../core/args';
import { clack } from '../../shared/prompts';

export interface PackageCodeRequest {
  /** The question asked in a terminal, where No is the default answer. */
  question: string;
  /** The error thrown without a terminal and without `--yes`. */
  refusal: string;
}

/**
 * Whether the code may run: yes with `--yes`, else the answer at the prompt. Without a terminal and without `--yes`,
 * throws `request.refusal`.
 */
export async function confirmPackageCode(request: PackageCodeRequest, opts: ParsedArgs): Promise<boolean> {
  if (opts.yes) return true;
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) throw new Error(request.refusal);
  const p = await clack();
  const confirmed = await p.confirm({ message: request.question, initialValue: false });
  if (p.isCancel(confirmed)) throw new Error('Install cancelled.');
  return confirmed === true;
}

const BUILD_HINT =
  'To build it, pass --yes, or run frontmcp build --target node in the package first and install it again.';

/** What building a package with no prebuilt manifest runs, for the prompt and its messages. */
export function buildRequest(source: string): PackageCodeRequest {
  const runs =
    `${source} has no prebuilt manifest. Building it runs npm install and frontmcp build in the package, which run ` +
    'its install scripts and its frontmcp.config.';
  return {
    question: `${runs} Continue?`,
    refusal: `${runs} Nothing was installed. ${BUILD_HINT}`,
  };
}

/** The message of a build declined at the prompt. */
export function buildDeclinedMessage(source: string): string {
  return `${source} was not built, and nothing was installed. ${BUILD_HINT}`;
}

/** What installing runtime packages from local folders runs, for the prompt and its messages. */
export function localPackagesRequest(app: string, packages: readonly string[]): PackageCodeRequest {
  const one = packages.length === 1;
  const runs =
    `${app} installs ${packages.join(', ')} from ${one ? 'a local folder' : 'local folders'}, which runs ` +
    `${one ? 'its' : 'their'} install scripts.`;
  return {
    question: `${runs} Install ${one ? 'it' : 'them'}?`,
    refusal: `${runs} Nothing was installed. To install ${one ? 'it' : 'them'}, pass --yes.`,
  };
}

/** The message of local runtime packages the app needs at runtime, declined at the prompt. */
export function localPackagesNeededMessage(packages: readonly string[]): string {
  const list = packages.join(', ');
  return (
    `The app needs ${list} at runtime, and its package.json installs ${list} from a local folder, which was not ` +
    'confirmed. Nothing was installed. To install the app, confirm it: answer yes at the prompt, or pass --yes.'
  );
}
