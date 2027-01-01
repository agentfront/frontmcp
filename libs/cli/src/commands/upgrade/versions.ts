import { packageManagerCommand, spawnTool } from '../../shared/tool-command';
import { registryRangeOf } from '../package/install-manifest';

/** A failure the user can act on: the command prints the message without a stack trace and exits 1. */
export class UpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpgradeError';
  }
}

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/** A dependency spec this command can move: an exact version, or one behind `^` or `~`. */
export interface VersionRange {
  prefix: '' | '^' | '~';
  version: string;
}

/** Answers the version an npm dist-tag or range of a package points at. */
export type VersionLookup = (packageName: string, tagOrRange: string) => Promise<string>;

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const RANGE_PATTERN = /^([\^~]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

export function parseVersion(text: string): ParsedVersion | undefined {
  const match = VERSION_PATTERN.exec(text.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function parseRange(spec: string): VersionRange | undefined {
  const match = RANGE_PATTERN.exec(spec.trim());
  if (!match) return undefined;
  return { prefix: match[1] as VersionRange['prefix'], version: match[2] };
}

/** Semver precedence: negative when `left` comes first, 0 when equal, positive when `left` comes later. */
export function compareVersions(left: string, right: string): number {
  const leftVersion = parseVersion(left);
  const rightVersion = parseVersion(right);
  if (!leftVersion || !rightVersion) throw new UpgradeError(`Cannot compare the versions "${left}" and "${right}".`);
  for (const part of ['major', 'minor', 'patch'] as const) {
    if (leftVersion[part] !== rightVersion[part]) return leftVersion[part] - rightVersion[part];
  }
  return comparePrerelease(leftVersion.prerelease, rightVersion.prerelease);
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) return right.length - left.length;
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const order = compareIdentifier(left[index], right[index]);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

function compareIdentifier(left: string, right: string): number {
  const leftIsNumber = /^\d+$/.test(left);
  const rightIsNumber = /^\d+$/.test(right);
  if (leftIsNumber && rightIsNumber) return Number(left) - Number(right);
  if (leftIsNumber !== rightIsNumber) return leftIsNumber ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * The version to move to: `requested` itself when it is a version, else what the npm
 * registry's dist-tag or range of that name points at (`latest` when nothing is requested). Anything else is refused.
 */
export async function resolveTargetVersion(requested: string | undefined, lookup: VersionLookup): Promise<string> {
  const wanted = registryRangeOf(requested?.trim() || 'latest');
  if (wanted === undefined) {
    throw new UpgradeError(`"${requested}" is not a version, a version range or a dist-tag of frontmcp.`);
  }
  if (parseVersion(wanted)) return wanted;
  const version = await lookup('frontmcp', wanted);
  if (!parseVersion(version)) {
    throw new UpgradeError(`The npm registry has no version of frontmcp for "${wanted}".`);
  }
  return version;
}

/** `npm view <package>@<tag> version --json`, through the npm the project uses (its .npmrc, registry and proxy). */
export function npmViewVersion(cwd: string): VersionLookup {
  return (packageName, tagOrRange) =>
    new Promise((resolve, reject) => {
      const spec = `${packageName}@${tagOrRange}`;
      const child = spawnTool(packageManagerCommand('npm', ['view', spec, 'version', '--json']), { cwd });
      let output = '';
      let errorOutput = '';
      child.stdout?.on('data', (chunk) => (output += String(chunk)));
      child.stderr?.on('data', (chunk) => (errorOutput += String(chunk)));
      child.on('error', (error) => reject(new UpgradeError(`Could not run npm to look up ${spec}: ${error.message}`)));
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new UpgradeError(`npm view ${spec} failed: ${errorOutput.trim() || `exit code ${code}`}`));
          return;
        }
        resolve(highestVersionIn(output));
      });
    });
}

/** npm prints one version as a JSON string, and a range's matches as an array in the registry's order. */
export function highestVersionIn(npmJsonOutput: string): string {
  const trimmed = npmJsonOutput.trim();
  if (!trimmed) return '';
  const parsed = JSON.parse(trimmed) as unknown;
  if (typeof parsed === 'string') return parsed;
  if (!Array.isArray(parsed)) return '';
  const versions = parsed.map(String).filter((version) => parseVersion(version));
  return versions.reduce(
    (highest, version) => (compareVersions(version, highest) > 0 ? version : highest),
    versions[0] ?? '',
  );
}
