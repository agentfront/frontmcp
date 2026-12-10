// Installs a scaffolded app as a deploy does, its dependencies and devDependencies, with the workspace packages packed
// as the release packs them: node install-scaffold.mjs <app-dir>. Nothing resolves from the workspace's node_modules.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { npmInstall, withTarballs } from '../../../../../scripts/bench-footprint/install.mjs';
import { assertIsolated } from '../../../../../scripts/bench-footprint/lib.mjs';
import { packPackages, workspaceClosure, workspaceDistDirs } from '../../../../../scripts/bench-footprint/pack.mjs';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const appDir = path.resolve(process.argv[2]);
assertIsolated(appDir);
const manifest = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const distDirs = workspaceDistDirs(workspaceRoot);
const packed = packPackages(
  workspaceClosure([...Object.keys(manifest.dependencies), ...Object.keys(manifest.devDependencies)], distDirs),
  distDirs,
  path.join(path.dirname(appDir), 'tarballs'),
);
npmInstall(appDir, withTarballs(manifest, packed), { omitDev: false });
