// Cloudflare Worker bundles: what `wrangler deploy --dry-run` uploads, and a cold-start proxy in local workerd (Miniflare).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { bundleBreakdown, parseWranglerUpload, summarize } from './lib.mjs';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'bench-footprint', version: '1.0.0' },
  },
};
const CALL = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } };

/** A wrangler.toml for `main`, with the compatibility settings and vars of the scaffold's own. */
export function writeWranglerConfig(file, name, main, scaffoldConfig) {
  const settings = readFileSync(scaffoldConfig, 'utf8')
    .split('\n')
    .filter((line) => /^(compatibility_date|compatibility_flags)\s*=/.test(line));
  writeFileSync(
    file,
    [`name = "${name}"`, `main = "${main}"`, ...settings, '', '[vars]', 'NODE_ENV = "production"', ''].join('\n'),
  );
}

/** The packages esbuild could not resolve, from a failed wrangler build's output. */
export function unresolvedImports(output) {
  return [...new Set([...output.matchAll(/Could not resolve "([^"]+)"/g)].map((match) => match[1]))];
}

/** `wrangler deploy --dry-run`: the upload size it reports and the esbuild metafile of the bundle. */
export function wranglerBundle(wrangler, cwd, config, outdir, core) {
  const metafile = path.join(outdir, 'meta.json');
  let output;
  try {
    output = execFileSync(
      wrangler,
      ['deploy', '--dry-run', '--config', config, '--outdir', outdir, '--metafile', metafile],
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    const unresolved = unresolvedImports(`${error.stdout}${error.stderr}`);
    if (unresolved.length > 0) error.unresolved = unresolved;
    throw error;
  }
  const meta = JSON.parse(readFileSync(metafile, 'utf8'));
  const [bundle] = Object.entries(meta.outputs).find(([, candidate]) => candidate.entryPoint);
  return {
    ...parseWranglerUpload(output),
    bundle: path.resolve(cwd, bundle),
    breakdown: bundleBreakdown(meta, { core }),
  };
}

async function post(mf, body, sessionId) {
  const headers = sessionId ? { ...MCP_HEADERS, 'mcp-session-id': sessionId } : MCP_HEADERS;
  return mf.dispatchFetch('http://localhost/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
}

/** Start workerd on the bundle and time it ready, then its first `initialize` and `tools/call`, all from the start. */
async function coldStart(Miniflare, options, mcp) {
  const started = performance.now();
  const mf = new Miniflare(options);
  try {
    await mf.ready;
    const readyMs = performance.now() - started;
    if (!mcp) {
      await (await mf.dispatchFetch('http://localhost/')).text();
      return { readyMs, firstResponseMs: performance.now() - started };
    }
    const initialize = await post(mf, INITIALIZE);
    const sessionId = initialize.headers.get('mcp-session-id');
    await initialize.text();
    const firstResponseMs = performance.now() - started;
    const reply = await (await post(mf, CALL, sessionId)).text();
    if (!reply.includes('"id":2') || reply.includes('"error"') || reply.includes('"isError":true')) {
      throw new Error(`the Worker answered its first tools/call with ${reply}`);
    }
    return { readyMs, firstResponseMs, firstCallMs: performance.now() - started };
  } finally {
    await mf.dispose();
  }
}

/** Cold starts of each Worker `{ config, bundle, mcp }` in turns, one warm-up dropped, on the workspace's Miniflare. */
export async function runColdStarts(workspaceRoot, workers, runs) {
  const requireFromRoot = createRequire(path.join(workspaceRoot, 'package.json'));
  const { Miniflare, convertV4MiniflareOptions } = requireFromRoot('miniflare');
  const { unstable_getMiniflareWorkerOptions } = requireFromRoot('wrangler');
  const options = Object.fromEntries(
    Object.entries(workers).map(([name, { config, bundle }]) => {
      const { compatibilityDate, compatibilityFlags, durableObjects, bindings } =
        unstable_getMiniflareWorkerOptions(config).workerOptions;
      const worker = {
        modules: true,
        scriptPath: bundle,
        // Module names are relative to this root; a path that climbs out of it fails in workerd
        modulesRoot: path.dirname(bundle),
        compatibilityDate,
        compatibilityFlags,
        durableObjects,
        bindings: { ...bindings, MCP_SESSION_SECRET: 'a'.repeat(64) },
        handleStructuredLogs: () => undefined,
      };
      return [name, convertV4MiniflareOptions(worker)];
    }),
  );
  const samples = {};
  for (let run = -1; run < runs; run++) {
    for (const [name, { mcp }] of Object.entries(workers)) {
      const sample = await coldStart(Miniflare, options[name], mcp);
      if (run >= 0) (samples[name] ??= []).push(sample);
    }
  }
  return Object.fromEntries(Object.entries(samples).map(([name, list]) => [name, summarize(list)]));
}
