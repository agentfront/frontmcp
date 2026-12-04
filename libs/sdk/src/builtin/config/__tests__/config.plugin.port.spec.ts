/**
 * The server's port and a `PORT` in ConfigPlugin's `.env` files (BC2-022). One order, most important first: `PORT`
 * in the process environment, a `PORT` in `.env` (applied in `ConfigPlugin.init()`, while the options are built),
 * `@FrontMcp`'s `http.port`, `FRONTMCP_HTTP_PORT` (the frontmcp.config port the CLI passes), then 3000.
 * `applyPort` is gone: a config that still sets it gets one warning naming the entry.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import 'reflect-metadata';

import { httpOptionsSchema, resolveHttpPort } from '../../../common';
import ConfigPlugin from '../config.plugin';
import type { ConfigPluginOptionsInput } from '../config.types';

let dir: string;
const saved = { PORT: process.env['PORT'], FRONTMCP_HTTP_PORT: process.env['FRONTMCP_HTTP_PORT'] };

/** The port a server with `http` listens on, its options built after `ConfigPlugin.init(options)`. */
function portWith(options: ConfigPluginOptionsInput<object>, http: { port?: number } = {}): number {
  ConfigPlugin.init({ basePath: dir, ...options });
  return httpOptionsSchema.parse(http).port;
}

describe('the server port', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'frontmcp-config-port-'));
    await writeFile(join(dir, '.env'), 'PORT=4567\nOTHER=kept-for-later\n');
    delete process.env['PORT'];
    delete process.env['FRONTMCP_HTTP_PORT'];
    delete process.env['OTHER'];
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env['OTHER'];
    await rm(dir, { recursive: true, force: true });
  });

  it('follows one order: PORT, http.port, FRONTMCP_HTTP_PORT, then 3000', () => {
    expect(resolveHttpPort()).toBe(3000);
    process.env['FRONTMCP_HTTP_PORT'] = '4100';
    expect(resolveHttpPort()).toBe(4100);
    expect(resolveHttpPort(4200)).toBe(4200);
    process.env['PORT'] = '4300';
    expect(resolveHttpPort(4200)).toBe(4300);
    expect(httpOptionsSchema.parse({ port: 4200 }).port).toBe(4300);
  });

  it('ignores a PORT that is not a positive integer', () => {
    process.env['PORT'] = 'eighty';
    expect(resolveHttpPort(4200)).toBe(4200);
    process.env['PORT'] = '0';
    expect(resolveHttpPort()).toBe(3000);
  });

  it('takes the PORT of .env by default, ahead of http.port', () => {
    expect(portWith({}, { port: 3000 })).toBe(4567);
  });

  it('lets .env.local override .env, and keeps a PORT the environment has', async () => {
    await writeFile(join(dir, '.env.local'), 'PORT=4568\n');
    expect(portWith({})).toBe(4568);

    process.env['PORT'] = '5000';
    expect(portWith({}, { port: 3000 })).toBe(5000);
  });

  it('applies only PORT early, and nothing with loadEnv or populateProcessEnv off', () => {
    ConfigPlugin.init({ basePath: dir, loadEnv: false });
    ConfigPlugin.init({ basePath: dir, populateProcessEnv: false });
    expect(process.env['PORT']).toBeUndefined();

    ConfigPlugin.init({ basePath: dir });
    expect(process.env['PORT']).toBe('4567');
    expect(process.env['OTHER']).toBeUndefined();
  });

  it('warns once that applyPort is no longer an option, naming BC2-022', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      ConfigPlugin.init({ basePath: dir, applyPort: false } as ConfigPluginOptionsInput<object>);
      ConfigPlugin.init({ basePath: dir, applyPort: true } as ConfigPluginOptionsInput<object>);

      const lines = warn.mock.calls.map(([message]) => String(message)).filter((line) => line.includes('applyPort'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('#bc2-022-one-port-precedence-with-the-process-environment-first');
      expect(process.env['PORT']).toBe('4567');
    } finally {
      warn.mockRestore();
    }
  });
});
