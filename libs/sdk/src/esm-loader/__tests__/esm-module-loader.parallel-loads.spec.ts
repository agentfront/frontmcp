import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { EsmPackageLoadError } from '../../errors/esm.errors';
import { EsmCacheManager } from '../esm-cache';
import { EsmModuleLoader } from '../esm-module-loader';
import { parsePackageSpecifier } from '../package-specifier';
import { VersionResolver } from '../version-resolver';
import { SIMPLE_TOOLS_V1 } from './helpers/esm-fixtures';

jest.mock('../version-resolver');

const ITERATIONS = 200;
const STAGGER_STEPS = 20;
const specifier = parsePackageSpecifier('@test/simple-tools@1.0.0');

function bundleResponse(): Response {
  return new Response(SIMPLE_TOOLS_V1, { status: 200 });
}

async function waitTicks(ticks: number): Promise<void> {
  for (let tick = 0; tick < ticks; tick++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('parallel loads of one package version with the disk cache on', () => {
  const realFetch = globalThis.fetch;
  const fetchMock = jest.fn(async () => bundleResponse());
  let cacheDirs: string[] = [];

  beforeAll(() => {
    jest.mocked(VersionResolver).mockImplementation(
      () =>
        ({
          resolve: jest.fn(async () => ({ resolvedVersion: '1.0.0', availableVersions: ['1.0.0'] })),
        }) as unknown as VersionResolver,
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  afterEach(async () => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => bundleResponse());
    await Promise.all(cacheDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    cacheDirs = [];
  });

  /** A loader on `cacheDir` of its own, as each `App.esm()` entry has. */
  function loaderOn(cacheDir: string): EsmModuleLoader {
    return new EsmModuleLoader({ cache: new EsmCacheManager({ cacheDir, maxAgeMs: 60_000 }) });
  }

  async function freshCacheDir(): Promise<string> {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'esm-parallel-'));
    cacheDirs.push(cacheDir);
    return cacheDir;
  }

  /** Two loads of one version on one fresh cache folder, the second started `secondLoadDelayTicks` later. */
  async function loadTwice(secondLoadDelayTicks: number) {
    const cacheDir = await freshCacheDir();
    const firstLoad = loaderOn(cacheDir).load(specifier);
    const secondLoad = waitTicks(secondLoadDelayTicks).then(() => loaderOn(cacheDir).load(specifier));
    return Promise.allSettled([firstLoad, secondLoad]);
  }

  it('gives every load the full manifest, however the two loads overlap', async () => {
    const failures: string[] = [];
    for (let iteration = 0; iteration < ITERATIONS; iteration++) {
      for (const outcome of await loadTwice(iteration % STAGGER_STEPS)) {
        if (outcome.status === 'rejected') {
          failures.push((outcome.reason as Error).message);
        } else if (outcome.value.manifest.tools?.length !== 1) {
          failures.push(`manifest without its tool: ${JSON.stringify(outcome.value.manifest)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('fetches the bundle once for two loads that run at the same time', async () => {
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return bundleResponse();
    });

    const outcomes = await loadTwice(0);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails both loads when the shared fetch fails, and fetches again on the next load', async () => {
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('network down');
    });

    const outcomes = await loadTwice(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('rejected');
      expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(EsmPackageLoadError);
    }

    fetchMock.mockImplementation(async () => bundleResponse());
    const retry = await loaderOn(await freshCacheDir()).load(specifier);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retry.manifest.tools).toHaveLength(1);
  });
});
