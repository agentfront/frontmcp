/**
 * A `PORT` in ConfigPlugin's `.env` files and the server's port. FrontMCP reads `PORT` for `http.port` when the
 * `@FrontMcp` options are parsed, before the plugin loads its files at server start.
 * - By default the server keeps its port, as in 1.15.1, and startup warns once when the files' `PORT` differs.
 * - `applyPort: true` applies the files' `PORT` in `ConfigPlugin.init()`, while the options are built; an
 *   explicit `http.port` and a `PORT` already in the environment still win.
 * - `applyPort: false` keeps the port without the warning.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import 'reflect-metadata';

import { httpOptionsSchema, type FrontMcpConfigType, type FrontMcpLogger } from '../../../common';
import ConfigPlugin from '../config.plugin';
import { ConfigPluginConfigToken } from '../config.symbols';
import type { ConfigPluginOptions, ConfigPluginOptionsInput } from '../config.types';
import { ConfigService } from '../providers/config.service';

type ServiceFactory = (
  options: ConfigPluginOptions<object>,
  logger: FrontMcpLogger,
  serverConfig?: FrontMcpConfigType,
) => Promise<ConfigService<object>>;

let dir: string;
const originalPort = process.env['PORT'];

/** Build the plugin as a server would: init() while its options are built, then the service at start. */
async function startPlugin(options: ConfigPluginOptionsInput<object>) {
  ConfigPlugin.init({ basePath: dir, ...options });
  const serverConfig = { http: httpOptionsSchema.parse({}) } as unknown as FrontMcpConfigType;
  const providers = ConfigPlugin.dynamicProviders({ basePath: dir, ...options });
  const pluginOptions = providers.find((p) => 'provide' in p && p.provide === ConfigPluginConfigToken);
  const service = providers.find((p) => 'provide' in p && p.provide === ConfigService);
  const warn = jest.fn();
  await (service as { useFactory: ServiceFactory }).useFactory(
    (pluginOptions as { useValue: ConfigPluginOptions<object> }).useValue,
    { warn } as unknown as FrontMcpLogger,
    serverConfig,
  );
  return { port: serverConfig.http?.port, warn };
}

const portWarnings = (warn: jest.Mock) =>
  warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('applyPort'));

describe('ConfigPlugin and PORT in .env', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'frontmcp-config-port-'));
    await writeFile(join(dir, '.env'), 'PORT=4567\nOTHER=kept-for-later\n');
    delete process.env['PORT'];
    delete process.env['OTHER'];
  });

  afterEach(async () => {
    if (originalPort === undefined) delete process.env['PORT'];
    else process.env['PORT'] = originalPort;
    delete process.env['OTHER'];
    await rm(dir, { recursive: true, force: true });
  });

  it('by default keeps the port, and warns once naming the variable and the option, not the value', async () => {
    const { port, warn } = await startPlugin({});

    expect(port).toBe(3000);
    const warnings = portWarnings(warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('PORT is set in a .env file');
    expect(warnings[0]).toContain('ConfigPlugin.init({ applyPort: true })');
    expect(warnings[0]).toContain('In 2.0');
    expect(warnings[0]).not.toContain('4567');
  });

  it('by default does not warn when the file sets the port the server uses, or the environment sets PORT', async () => {
    await writeFile(join(dir, '.env'), 'PORT=3000\n');
    expect(portWarnings((await startPlugin({})).warn)).toEqual([]);

    await writeFile(join(dir, '.env'), 'PORT=4567\n');
    process.env['PORT'] = '5000';
    const { port, warn } = await startPlugin({});
    expect(port).toBe(5000);
    expect(portWarnings(warn)).toEqual([]);
  });

  it('with applyPort: true, makes the PORT of .env the default for http.port, without the warning', async () => {
    const { port, warn } = await startPlugin({ applyPort: true });

    expect(port).toBe(4567);
    expect(httpOptionsSchema.parse({ port: 3000 }).port).toBe(3000);
    expect(portWarnings(warn)).toEqual([]);
  });

  it('with applyPort: true, lets .env.local override .env, and keeps a PORT the environment has', async () => {
    await writeFile(join(dir, '.env.local'), 'PORT=4568\n');
    expect((await startPlugin({ applyPort: true })).port).toBe(4568);

    process.env['PORT'] = '5000';
    expect((await startPlugin({ applyPort: true })).port).toBe(5000);
  });

  it('with applyPort: true, applies only PORT early, and nothing with loadEnv or populateProcessEnv off', () => {
    ConfigPlugin.init({ basePath: dir, applyPort: true, loadEnv: false });
    ConfigPlugin.init({ basePath: dir, applyPort: true, populateProcessEnv: false });
    expect(process.env['PORT']).toBeUndefined();

    ConfigPlugin.init({ basePath: dir, applyPort: true });
    expect(process.env['PORT']).toBe('4567');
    expect(process.env['OTHER']).toBeUndefined();
  });

  it('with applyPort: false, keeps the port without the warning', async () => {
    const { port, warn } = await startPlugin({ applyPort: false });

    expect(port).toBe(3000);
    expect(portWarnings(warn)).toEqual([]);
  });
});
