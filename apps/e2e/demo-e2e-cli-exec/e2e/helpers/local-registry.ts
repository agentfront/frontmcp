/**
 * An npm registry on 127.0.0.1 for the install specs: it serves the packages a spec publishes to it, and nothing else.
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import * as path from 'node:path';

import { bytesToHex, mkdir, readFileBuffer, sha1, writeFile } from '@frontmcp/utils';

export interface LocalRegistry {
  /** The registry URL, ending with `/`, for `npm_config_registry`. */
  url: string;
  /** Packs a package.json of `name@version` with `fields`, plus `files`, and serves it; the last one is `latest`. */
  publish(
    name: string,
    version: string,
    fields?: Record<string, unknown>,
    files?: Record<string, string>,
  ): Promise<void>;
  close(): Promise<void>;
}

interface PublishedVersion {
  manifest: Record<string, unknown>;
  tarballPath: string;
  tarball: Buffer;
}

/** Runs `npm pack` in `dir` and returns the tarball's path, next to `dir`. */
export function packDirectory(dir: string): string {
  // Node refuses to spawn a .cmd without a shell; the relative destination keeps spaces out of the command line.
  const tarballName = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--silent', '--pack-destination', '..'],
    { cwd: dir, shell: process.platform === 'win32' },
  )
    .toString()
    .trim();
  return path.join(path.dirname(dir), tarballName);
}

/** Starts a registry that keeps the packages it packs under `scratchDir`. */
export async function startLocalRegistry(scratchDir: string): Promise<LocalRegistry> {
  const packages = new Map<string, Map<string, PublishedVersion>>();
  let url = '';

  const server = createServer((req, res) => {
    const requested = decodeURIComponent((req.url ?? '/').slice(1));
    const versions = packages.get(requested);
    const tarballOf = [...packages.values()]
      .flatMap((byVersion) => [...byVersion.values()])
      .find((version) => version.tarballPath === requested);
    if (tarballOf) {
      res.end(tarballOf.tarball);
    } else if (versions) {
      const entries = [...versions.entries()];
      res.setHeader('content-type', 'application/json');
      // npm accepts a packument without `integrity` and checks the tarball against `shasum`.
      res.end(
        JSON.stringify({
          name: requested,
          'dist-tags': { latest: entries[entries.length - 1][0] },
          versions: Object.fromEntries(
            entries.map(([version, published]) => [
              version,
              {
                ...published.manifest,
                dist: { tarball: `${url}${published.tarballPath}`, shasum: bytesToHex(sha1(published.tarball)) },
              },
            ]),
          ),
        }),
      );
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no registry port');
  url = `http://127.0.0.1:${address.port}/`;

  return {
    url,
    async publish(name, version, fields = {}, files = {}) {
      const manifest = { name, version, ...fields };
      const dir = path.join(scratchDir, 'registry', `${name.replace('/', '__')}-${version}`, 'package');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest));
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
      }
      const tarballFile = packDirectory(dir);
      const byVersion = packages.get(name) ?? new Map<string, PublishedVersion>();
      byVersion.set(version, {
        manifest,
        tarballPath: `${name}/-/${path.basename(tarballFile)}`,
        tarball: await readFileBuffer(tarballFile),
      });
      packages.set(name, byVersion);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
