import { readFileSync } from 'fs';
import * as path from 'path';

import { c } from '../../core/colors';
import { getSelfVersion } from '../../core/version';
import { packageManagerCommand, runTool } from '../../shared/tool-command';
import { detectPackageManager, type DetectedPackageManager } from '../../shared/tsc';
import { findAutoFix, loadTypeScript, runAutoFix, type AutoFixReport } from './auto-fixes';
import {
  entriesBetween,
  entryLink,
  findUpgradeGuide,
  loadBreakingChanges,
  type BreakingChangeEntry,
} from './breaking-changes';
import {
  applyBumps,
  FileOverlay,
  findFrontMcpDependencies,
  findManifests,
  listSourceFiles,
  planBumps,
  planPeerBumps,
  type BumpPlan,
  type PeerPlan,
} from './project';
import { compareVersions, npmViewVersion, resolveTargetVersion, UpgradeError, type VersionLookup } from './versions';

export interface UpgradeOptions {
  cwd: string;
  /** A version, or an npm dist-tag or range of `frontmcp`; `latest` when absent. */
  to?: string;
  dryRun?: boolean;
}

export interface UpgradeServices {
  lookupVersion: VersionLookup;
  install: (packageManager: DetectedPackageManager, cwd: string) => Promise<void>;
  log: (line: string) => void;
  catalog: BreakingChangeEntry[];
  cliVersion: string;
}

export interface AppliedAutoFix extends AutoFixReport {
  entry: BreakingChangeEntry;
}

export interface UpgradeResult {
  fromVersion: string;
  toVersion: string;
  packageManager: DetectedPackageManager;
  plan: BumpPlan;
  /** Peers the project lists below the range the crossed entries take, raised in the same edit. */
  peers: PeerPlan;
  autoFixes: AppliedAutoFix[];
  /** Entries no automatic fix covered: those without one, and all of them when TypeScript is missing. */
  manualEntries: BreakingChangeEntry[];
  typescriptMissing: boolean;
  changedFiles: string[];
  dryRun: boolean;
}

export function defaultUpgradeServices(cwd: string): UpgradeServices {
  return {
    lookupVersion: npmViewVersion(cwd),
    install: (packageManager, dir) => runTool(packageManagerCommand(packageManager, ['install']), { cwd: dir }),
    log: (line) => console.log(line),
    catalog: loadBreakingChanges(),
    cliVersion: getSelfVersion(),
  };
}

export async function runUpgradeCommand(flags: { to?: string; dryRun?: boolean; guide?: boolean }): Promise<void> {
  const cwd = process.cwd();
  try {
    if (flags.guide) {
      await printUpgradeGuide();
      return;
    }
    await runUpgrade({ cwd, to: flags.to, dryRun: flags.dryRun }, defaultUpgradeServices(cwd));
  } catch (error) {
    if (!(error instanceof UpgradeError)) throw error;
    console.error(c('red', error.message));
    process.exitCode = 1;
  }
}

/** `frontmcp upgrade --guide`: the upgrade guide this install ships, as it is; resolves once written, as the CLI then exits. */
export function printUpgradeGuide(output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const guide = readFileSync(findUpgradeGuide(), 'utf8');
  return new Promise((resolve, reject) => output.write(guide, (error) => (error ? reject(error) : resolve())));
}

export async function runUpgrade(options: UpgradeOptions, services: UpgradeServices): Promise<UpgradeResult> {
  const root = path.resolve(options.cwd);
  const overlay = new FileOverlay();
  const manifests = findManifests(root);
  const dependencies = findFrontMcpDependencies(manifests, overlay);
  if (dependencies.length === 0) {
    throw new UpgradeError(`No @frontmcp/* or frontmcp package in ${describeFiles(root, manifests)}.`);
  }
  const toVersion = await resolveTargetVersion(options.to, services.lookupVersion);
  if (compareVersions(toVersion, services.cliVersion) > 0) {
    const command = `npx frontmcp@${toVersion} upgrade --to ${toVersion}${options.dryRun ? ' --dry-run' : ''}`;
    throw new UpgradeError(
      `This frontmcp CLI is ${services.cliVersion} and knows the breaking changes up to it, so it changed nothing.\n` +
        `Run the ${toVersion} CLI instead:\n  ${command}`,
    );
  }
  const plan = planBumps(dependencies, toVersion);
  if (!plan.currentVersion) {
    throw new UpgradeError('No FrontMCP package names a version to move from (such as ^1.13.2).');
  }
  if (plan.newer.length > 0) {
    const newer = plan.newer.map((dependency) => `${dependency.name}@${dependency.spec}`).join(', ');
    throw new UpgradeError(`${newer} is newer than ${toVersion}; frontmcp upgrade does not downgrade.`);
  }

  const entries = entriesBetween(services.catalog, plan.currentVersion, toVersion);
  applyBumps(plan.bumps, overlay);
  const peers = planPeerBumps(manifests, overlay, entries);
  applyBumps(peers.bumps, overlay);
  const ts = loadTypeScript(root);
  const autoFixes: AppliedAutoFix[] = [];
  if (ts) {
    const project = { ts, sourceFiles: listSourceFiles(root), manifests, files: overlay };
    for (const entry of entries) {
      const autoFix = entry.autoFix ? findAutoFix(entry.autoFix) : undefined;
      if (autoFix) autoFixes.push({ ...runAutoFix(autoFix, project), entry });
    }
  }

  const result: UpgradeResult = {
    fromVersion: plan.currentVersion,
    toVersion,
    packageManager: detectPackageManager(root),
    plan,
    peers,
    autoFixes,
    manualEntries: entries.filter(
      (entry) => !autoFixes.some((applied) => applied.entry === entry && applied.changedFiles.length > 0),
    ),
    typescriptMissing: !ts && entries.some((entry) => entry.autoFix),
    changedFiles: overlay.changedFiles(),
    dryRun: options.dryRun === true,
  };
  for (const line of formatUpgradeSummary(result, root)) services.log(line);
  if (result.dryRun || plan.bumps.length === 0) return result;

  overlay.flush();
  services.log(`Wrote ${result.changedFiles.length} files. Running \`${result.packageManager} install\`...`);
  try {
    await services.install(result.packageManager, root);
  } catch (error) {
    const install = `\`${result.packageManager} install\``;
    const skipped = result.peers.skipped.map(
      (peer) =>
        `\n  ${path.relative(root, peer.manifest) || '.'}  ${peer.name} ${peer.spec}  (${peer.entries.join(', ')})`,
    );
    const next =
      skipped.length === 0
        ? `run ${install} again.`
        : `raise these peers, left as they are, to the range Phase 2 of \`frontmcp upgrade --guide\` gives each, then run ${install} again:${skipped.join('')}`;
    throw new UpgradeError(
      `${result.packageManager} install failed: ${(error as Error).message}\n` +
        `The package.json files and code changes are written; ${next}`,
    );
  }
  services.log(c('green', `Done: FrontMCP ${toVersion} is installed.`));
  return result;
}

export function formatUpgradeSummary(result: UpgradeResult, root: string): string[] {
  const relative = (file: string): string => path.relative(root, file) || '.';
  const { plan } = result;
  const skippedLines = plan.skipped.map((skipped) =>
    c('gray', `  left as is: ${relative(skipped.manifest)}  ${skipped.name} ${skipped.spec}`),
  );
  if (plan.bumps.length === 0) {
    if (skippedLines.length === 0)
      return [`Every FrontMCP package is already at ${result.toVersion}; nothing to upgrade.`];
    return [`Every FrontMCP package with a version to move is already at ${result.toVersion}.`, ...skippedLines];
  }

  const lines = [
    c('bold', `FrontMCP ${result.fromVersion} -> ${result.toVersion} (${result.packageManager})`) +
      (result.dryRun ? c('yellow', '  dry run: nothing is changed') : ''),
    '',
    c('bold', `Packages (${plan.bumps.length})`),
  ];
  for (const bump of plan.bumps) {
    lines.push(`  ${relative(bump.manifest)}  ${bump.name} ${bump.from} -> ${bump.to}`);
  }
  lines.push(...skippedLines);

  const { peers } = result;
  if (peers.bumps.length + peers.skipped.length > 0) {
    lines.push('', c('bold', `Peers raised to the range ${result.toVersion} takes (${peers.bumps.length})`));
  }
  for (const bump of peers.bumps) {
    lines.push(`  ${relative(bump.manifest)}  ${bump.name} ${bump.from} -> ${bump.to}  (${bump.entries.join(', ')})`);
  }
  for (const skipped of peers.skipped) {
    lines.push(
      c(
        'gray',
        `  left as is: ${relative(skipped.manifest)}  ${skipped.name} ${skipped.spec}  (${skipped.entries.join(', ')})`,
      ),
    );
  }

  if (result.autoFixes.length > 0) {
    const changingFixes = result.autoFixes.filter((applied) => applied.changedFiles.length > 0);
    if (changingFixes.length === 0) {
      lines.push('', 'No automatic fix changed any file.');
    } else {
      const appliedFixes = countOf(changingFixes.length, 'automatic fix', 'automatic fixes');
      lines.push('', c('bold', `${result.dryRun ? 'Would apply' : 'Applied'} ${appliedFixes}:`));
    }
    for (const applied of changingFixes) {
      lines.push(`  ${applied.entry.id} ${applied.id}: ${countOf(applied.changedFiles.length, 'file', 'files')}`);
      for (const file of applied.changedFiles) lines.push(c('gray', `    ${relative(file)}`));
    }
    const notes = result.autoFixes.flatMap((applied) =>
      applied.notes.map((note) => `    ${relative(note.file)}:${note.line}  ${applied.entry.id}: ${note.message}`),
    );
    if (notes.length > 0) lines.push(c('yellow', '  Left for you to change:'), ...notes);
  }
  if (result.typescriptMissing) {
    lines.push('', c('yellow', 'No automatic fix ran: TypeScript is not installed in the project.'));
  }

  if (result.manualEntries.length > 0) {
    const manualChanges = countOf(result.manualEntries.length, 'change', 'changes');
    lines.push('', c('bold', `${manualChanges} to read by hand:`));
    for (const entry of result.manualEntries) {
      lines.push(`  ${entry.id} ${entry.title}`, c('gray', `    ${entryLink(entry)}`));
    }
  }

  if (result.dryRun) {
    lines.push('', `Would write ${result.changedFiles.length} files and run \`${result.packageManager} install\`.`);
  }
  return lines;
}

function countOf(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function describeFiles(root: string, files: string[]): string {
  return files.map((file) => path.relative(root, file)).join(', ');
}
