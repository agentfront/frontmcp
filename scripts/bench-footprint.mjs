#!/usr/bin/env node
// Install, startup and Worker footprint of FrontMCP packed from this checkout against the official MCP SDK (#1623).
// yarn perf:footprint [--quick] [--runs 30] [--worker-runs 15] [--out <dir>] [--work <dir>] [--keep] [--baseline <json>]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureInstall, npmInstall, withTarballs } from './bench-footprint/install.mjs';
import { assertOutputKept, assertWorkDir, parseArgs, scratchDir, withScratch } from './bench-footprint/lib.mjs';
import { packPackages, registryTarball, workspaceClosure, workspaceDistDirs } from './bench-footprint/pack.mjs';
import { renderReport } from './bench-footprint/report.mjs';
import { runStartup } from './bench-footprint/startup.mjs';
import { runColdStarts, wranglerBundle, writeWranglerConfig } from './bench-footprint/worker.mjs';

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(workspaceRoot, 'scripts/bench-footprint/fixtures');
const cli = path.join(workspaceRoot, 'libs/cli/dist/src/core/cli.js');
const wrangler = path.join(workspaceRoot, 'node_modules/.bin/wrangler');
const versionOf = (name) =>
  JSON.parse(readFileSync(path.join(workspaceRoot, 'node_modules', name, 'package.json'), 'utf8')).version;

const options = parseArgs(process.argv.slice(2), workspaceRoot);
const log = (message) => process.stderr.write(`[bench-footprint] ${message}\n`);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
// Everything goes in a new child of --work, and only that child is deleted: never a directory the run didn't create
const scratch = scratchDir(options.work);
const work = (...parts) => path.join(scratch, ...parts);

// The official SDK at the versions this workspace pins, so a rerun installs the same baseline
const official = {
  server: versionOf('@modelcontextprotocol/server'),
  node: versionOf('@modelcontextprotocol/node'),
  zod: versionOf('zod'),
};

function scaffold(name, target) {
  execFileSync(process.execPath, [cli, 'create', name, '--yes', '--target', target, '--skills', 'none', '--no-cicd'], {
    cwd: work(),
    stdio: 'ignore',
  });
  return work(name);
}

function install(dir, manifest, omitDev, core) {
  log(`npm install in ${path.relative(scratch, dir)}`);
  mkdirSync(dir, { recursive: true });
  npmInstall(dir, manifest, { omitDev });
  return measureInstall(dir, { core });
}

// An earlier footprint.json to compare with, read now: --out may be where it lives
const baseline = options.baseline ? baselineOf(readJson(options.baseline)) : undefined;

/** The numbers of a result that the report compares, without its breakdowns. */
function baselineOf(earlier) {
  const sizes = ({ packages, bytes, diskBytes }) => ({ packages, bytes, diskBytes });
  return {
    date: earlier.date,
    sdkVersion: earlier.sdkVersion,
    install: Object.fromEntries(Object.entries(earlier.install).map(([name, scenario]) => [name, sizes(scenario)])),
    startup: earlier.startup,
    worker: {
      bundles: Object.fromEntries(
        Object.entries(earlier.worker.bundles).map(([name, { uploadKiB, gzipKiB }]) => [name, { uploadKiB, gzipKiB }]),
      ),
      coldStart: earlier.worker.coldStart,
    },
  };
}

const loadAtStart = os.loadavg()[0];
assertWorkDir(options.work);
assertOutputKept(options.out, scratch);
mkdirSync(options.work, { recursive: true });
// The run's files go in the scratch child, deleted afterwards (a failed run's too) unless --keep
const result = await withScratch(scratch, options.keep, log, async () => {
  log(`working in ${scratch}`);

  const minimalApp = scaffold('minimal-app', 'node');
  const workerApp = scaffold('worker-app', 'cloudflare');
  const minimalManifest = readJson(path.join(minimalApp, 'package.json'));
  const workerManifest = readJson(path.join(workerApp, 'package.json'));

  const distDirs = workspaceDistDirs(workspaceRoot);
  const wanted = [minimalManifest, workerManifest].flatMap((manifest) => [
    ...Object.keys(manifest.dependencies),
    ...Object.keys(manifest.devDependencies),
  ]);
  log('npm pack of the workspace packages');
  const packed = packPackages(workspaceClosure(wanted, distDirs), distDirs, work('tarballs'));
  const sdkVersion = packed['@frontmcp/sdk'].version;

  const installs = {
    sdk: install(
      work('sdk'),
      withTarballs({ name: 'sdk-alone', private: true, dependencies: { '@frontmcp/sdk': sdkVersion } }, packed),
      true,
      ['@frontmcp/sdk'],
    ),
    officialServer: install(
      work('official-server'),
      {
        name: 'official-server-alone',
        private: true,
        dependencies: { '@modelcontextprotocol/server': official.server },
      },
      true,
      ['@modelcontextprotocol/server'],
    ),
    minimalApp: install(minimalApp, withTarballs(minimalManifest, packed), true, ['@frontmcp/sdk']),
    officialApp: install(
      work('official-app'),
      {
        name: 'official-app',
        private: true,
        dependencies: {
          '@modelcontextprotocol/server': official.server,
          '@modelcontextprotocol/node': official.node,
          zod: official.zod,
        },
      },
      true,
      ['@modelcontextprotocol/server'],
    ),
    workerApp: install(workerApp, withTarballs(workerManifest, packed), false, ['@frontmcp/sdk']),
  };

  const tarballs = {
    frontmcp: Object.fromEntries(
      workspaceClosure(['@frontmcp/sdk'], distDirs).map((name) => {
        const { version, tarballBytes, unpackedBytes, files } = packed[name];
        return [name, { version, tarballBytes, unpackedBytes, files }];
      }),
    ),
    official: Object.fromEntries(
      ['@modelcontextprotocol/server', '@modelcontextprotocol/core', '@modelcontextprotocol/node'].map((name) => [
        name,
        registryTarball(`${name}@${versionOf(name)}`),
      ]),
    ),
  };

  log(`startup, ${options.runs} runs`);
  copyFileSync(path.join(fixtures, 'frontmcp-server.cjs'), path.join(minimalApp, 'frontmcp-server.cjs'));
  copyFileSync(path.join(fixtures, 'official-server.cjs'), work('official-app', 'official-server.cjs'));
  const startup = await runStartup(
    {
      frontmcp: { cwd: minimalApp, script: 'frontmcp-server.cjs' },
      official: { cwd: work('official-app'), script: 'official-server.cjs' },
    },
    options.runs,
  );

  log('Worker bundles');
  execFileSync(path.join(workerApp, 'node_modules/.bin/frontmcp'), ['build', '--target', 'cloudflare'], {
    cwd: workerApp,
    stdio: 'ignore',
  });
  const scaffoldConfig = path.join(workerApp, 'wrangler.toml');
  const otherWorkers = {
    frontmcpEdge: [workerApp, 'edge-worker.mjs'],
    official: [work('official-app'), 'official-worker.mjs'],
    hello: [work('hello'), 'hello-worker.mjs'],
  };
  const workerConfigs = { frontmcpTarget: [workerApp, 'wrangler.toml'] };
  for (const [name, [dir, file]] of Object.entries(otherWorkers)) {
    mkdirSync(dir, { recursive: true });
    copyFileSync(path.join(fixtures, file), path.join(dir, file));
    writeWranglerConfig(
      path.join(dir, `wrangler.${name}.toml`),
      `footprint-${name.toLowerCase()}`,
      file,
      scaffoldConfig,
    );
    workerConfigs[name] = [dir, `wrangler.${name}.toml`];
  }
  // The subjects themselves: leaving them out is no candidate
  const CORE = ['@frontmcp/sdk', '@frontmcp/edge', '@modelcontextprotocol/server'];
  // Optional peers a fresh scaffold lacks but the bundle imports: recorded, then installed so wrangler can finish
  const peerRanges = Object.assign(
    {},
    ...[...distDirs.values()].map((dir) =>
      existsSync(path.join(dir, 'package.json')) ? readJson(path.join(dir, 'package.json')).peerDependencies : {},
    ),
  );
  const installedToBundle = [];
  function bundleWorker(name, dir, config) {
    for (;;) {
      try {
        return {
          ...wranglerBundle(wrangler, dir, config, work('bundles', name), CORE),
          config: path.join(dir, config),
        };
      } catch (error) {
        const missing = (error.unresolved ?? []).filter((peer) => !installedToBundle.includes(peer));
        if (missing.length === 0) throw error;
        log(
          `${name}: wrangler could not resolve ${missing.join(', ')}; installing ${missing.length === 1 ? 'it' : 'them'}`,
        );
        installedToBundle.push(...missing);
        const specs = missing.map((peer) => (peerRanges[peer] ? `${peer}@${peerRanges[peer]}` : peer));
        execFileSync(
          'npm',
          ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', ...specs],
          { cwd: dir, stdio: 'ignore' },
        );
      }
    }
  }
  const bundles = Object.fromEntries(
    Object.entries(workerConfigs).map(([name, [dir, config]]) => [name, bundleWorker(name, dir, config)]),
  );

  log(`Worker cold starts, ${options.workerRuns} runs`);
  const coldStart = await runColdStarts(
    workspaceRoot,
    Object.fromEntries(
      Object.entries(bundles).map(([name, { config, bundle }]) => [name, { config, bundle, mcp: name !== 'hello' }]),
    ),
    options.workerRuns,
  );

  return {
    date: new Date().toISOString(),
    environment: {
      node: process.version,
      npm: execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim(),
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: `${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} cores)`,
      memory: os.totalmem(),
      // Other work on the machine skews the timings: the 1-minute load average at the start and the end
      loadAverage: [loadAtStart, os.loadavg()[0]].map((load) => Math.round(load * 10) / 10),
      wrangler: versionOf('wrangler'),
      miniflare: versionOf('miniflare'),
    },
    quick: options.quick,
    runs: options.runs,
    workerRuns: options.workerRuns,
    sdkVersion,
    official,
    install: installs,
    tarballs,
    startup,
    worker: {
      installedToBundle,
      bundles: Object.fromEntries(
        Object.entries(bundles).map(([name, { uploadKiB, gzipKiB, breakdown }]) => [
          name,
          { uploadKiB, gzipKiB, breakdown },
        ]),
      ),
      coldStart,
    },
    ...(baseline ? { baseline } : {}),
  };
});

mkdirSync(options.out, { recursive: true });
writeFileSync(path.join(options.out, 'footprint.json'), `${JSON.stringify(result, null, 2)}\n`);
writeFileSync(path.join(options.out, 'footprint.md'), renderReport(result));
log(`written to ${path.join(options.out, 'footprint.json')} and footprint.md`);
