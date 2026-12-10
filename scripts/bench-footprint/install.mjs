// Installs an app with npm, the workspace packages taken from their packed tarballs, and measures what landed on disk.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { chainTo, exclusiveBytes, formatChain, lockfileGraph, reach } from './lib.mjs';

/** Points each workspace package at its tarball, in the dependencies and in `overrides` for the nested ones. */
export function withTarballs(manifest, packed) {
  const local = (deps) =>
    Object.fromEntries(
      Object.entries(deps ?? {}).map(([name, range]) => [name, packed[name] ? `file:${packed[name].tarball}` : range]),
    );
  const overrides = Object.fromEntries(Object.entries(packed).map(([name, { tarball }]) => [name, `file:${tarball}`]));
  return {
    ...manifest,
    dependencies: local(manifest.dependencies),
    devDependencies: local(manifest.devDependencies),
    overrides,
  };
}

export function npmInstall(dir, manifest, { omitDev }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  execFileSync('npm', omitDev ? [...args, '--omit=dev'] : args, { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
}

/** Apparent bytes and allocated disk bytes of the files under `dir`, leaving out nested node_modules if asked. */
function directorySize(dir, skipNodeModules) {
  let bytes = 0;
  let diskBytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipNodeModules && entry.name === 'node_modules') continue;
    const file = path.join(dir, entry.name);
    const stat = lstatSync(file);
    if (entry.isDirectory()) {
      const inner = directorySize(file, false);
      bytes += inner.bytes;
      diskBytes += inner.diskBytes;
    } else if (!entry.isSymbolicLink()) {
      bytes += stat.size;
      diskBytes += stat.blocks * 512;
    }
  }
  return { bytes, diskBytes };
}

const nameOf = (packages, location) =>
  packages[location].name ?? location.slice(location.lastIndexOf('node_modules/') + 13);

/** Size of an install, its largest packages with their chains, and what leaving each out frees; `core` is never a candidate. */
export function measureInstall(dir, { core = [], top = 12 } = {}) {
  const locked = JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages;
  // The lockfile also lists what --omit=dev and other platforms' optional packages left out
  const packages = Object.fromEntries(
    Object.entries(locked).filter(([location]) => !location || existsSync(path.join(dir, location))),
  );
  const graph = lockfileGraph(packages);
  const sizes = new Map();
  for (const location of graph.keys()) {
    if (location) sizes.set(location, directorySize(path.join(dir, location), true).bytes);
  }
  const total = directorySize(path.join(dir, 'node_modules'), false);
  const parents = reach(graph, '');
  const describe = (location) => ({
    name: nameOf(packages, location),
    version: packages[location].version,
    bytes: sizes.get(location),
    chain: formatChain(
      chainTo(parents, location)
        .slice(1)
        .map((step) => nameOf(packages, step)),
    ),
  });
  const largest = [...sizes.keys()].sort((left, right) => sizes.get(right) - sizes.get(left)).slice(0, top);
  const candidates = [...sizes.keys()]
    .filter((location) => !core.includes(nameOf(packages, location)))
    .map((location) => {
      const freed = exclusiveBytes(graph, '', sizes, [location]);
      return { ...describe(location), savesBytes: freed.bytes, savesPackages: freed.nodes };
    })
    .sort((left, right) => right.savesBytes - left.savesBytes)
    .slice(0, top);
  return {
    packages: sizes.size,
    bytes: total.bytes,
    diskBytes: total.diskBytes,
    largest: largest.map(describe),
    candidates,
  };
}
