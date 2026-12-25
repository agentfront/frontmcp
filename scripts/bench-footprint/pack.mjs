// Packs the workspace packages an install needs with `npm pack` of their built dist, as the release workflow does.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Package name to its dist directory, for every package under libs/, plugins/ and adapters/. */
export function workspaceDistDirs(workspaceRoot) {
  const distDirs = new Map();
  for (const group of ['libs', 'plugins', 'adapters']) {
    for (const entry of readdirSync(path.join(workspaceRoot, group))) {
      const manifest = path.join(workspaceRoot, group, entry, 'package.json');
      if (existsSync(manifest)) distDirs.set(readJson(manifest).name, path.join(workspaceRoot, group, entry, 'dist'));
    }
  }
  return distDirs;
}

/** The workspace packages npm installs with `names`: dependencies and required peers, transitively. */
export function workspaceClosure(names, distDirs) {
  const closure = new Set();
  const pending = [...names];
  while (pending.length > 0) {
    const name = pending.pop();
    if (closure.has(name) || !distDirs.has(name)) continue;
    const manifestPath = path.join(distDirs.get(name), 'package.json');
    if (!existsSync(manifestPath)) throw new Error(`${name} is not built: run its nx build target first`);
    closure.add(name);
    const manifest = readJson(manifestPath);
    const requiredPeers = Object.keys(manifest.peerDependencies ?? {}).filter(
      (peer) => !manifest.peerDependenciesMeta?.[peer]?.optional,
    );
    pending.push(...Object.keys(manifest.dependencies ?? {}), ...requiredPeers);
  }
  return [...closure].sort();
}

/** `npm pack` of each package's dist: name to its tarball, packed and unpacked sizes and file count. */
export function packPackages(names, distDirs, destination) {
  mkdirSync(destination, { recursive: true });
  const packed = {};
  for (const name of names) {
    const output = execFileSync(
      'npm',
      ['pack', distDirs.get(name), '--json', '--ignore-scripts', '--pack-destination', destination],
      {
        encoding: 'utf8',
      },
    );
    const [result] = JSON.parse(output);
    packed[name] = {
      version: result.version,
      tarball: path.join(destination, result.filename),
      tarballBytes: result.size,
      unpackedBytes: result.unpackedSize,
      files: result.entryCount,
    };
  }
  return packed;
}

/** Sizes of a registry package's tarball, read by `npm pack --dry-run`. */
export function registryTarball(spec) {
  const [result] = JSON.parse(execFileSync('npm', ['pack', spec, '--dry-run', '--json'], { encoding: 'utf8' }));
  return {
    version: result.version,
    tarballBytes: result.size,
    unpackedBytes: result.unpackedSize,
    files: result.entryCount,
  };
}
