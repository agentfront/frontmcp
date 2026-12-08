/**
 * `ConfigPlugin`'s `envPrecedence`: which value wins for a variable set both in the process environment and in a
 * `.env` file. The environment wins by default, with a schema or without one (BC2-022); `'file'` lets the `.env`
 * file win in both modes. No warning either way.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import 'reflect-metadata';

import { type FrontMcpLogger } from '../../../common';
import ConfigPlugin from '../config.plugin';
import { ConfigPluginConfigToken } from '../config.symbols';
import type { ConfigPluginOptions, ConfigPluginOptionsInput } from '../config.types';
import { ConfigService } from '../providers/config.service';

type ServiceFactory = (options: ConfigPluginOptions<object>, logger: FrontMcpLogger) => Promise<ConfigService<object>>;

const schema = z.object({ desk: z.object({ name: z.string() }) });

let dir: string;

async function buildService(options: ConfigPluginOptionsInput<object>) {
  const providers = ConfigPlugin.dynamicProviders({ basePath: dir, populateProcessEnv: false, ...options });
  const pluginOptions = providers.find((p) => 'provide' in p && p.provide === ConfigPluginConfigToken);
  const service = providers.find((p) => 'provide' in p && p.provide === ConfigService);
  const warn = jest.fn();
  const factory = (service as { useFactory: ServiceFactory }).useFactory;
  const config = await factory((pluginOptions as { useValue: ConfigPluginOptions<object> }).useValue, {
    warn,
  } as unknown as FrontMcpLogger);
  return { config, warn };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'frontmcp-config-precedence-'));
  await writeFile(join(dir, '.env'), 'DESK_NAME=fromfile\n');
  process.env['DESK_NAME'] = 'fromshell';
});

afterEach(async () => {
  delete process.env['DESK_NAME'];
  await rm(dir, { recursive: true, force: true });
});

describe('ConfigPlugin envPrecedence', () => {
  it("without a schema, serves the environment's value by default, without a warning", async () => {
    const { config, warn } = await buildService({});

    expect(config.get('DESK_NAME' as never)).toBe('fromshell');
    expect(warn).not.toHaveBeenCalled();
  });

  it("without a schema, envPrecedence: 'process' serves the environment's value, without a warning", async () => {
    const { config, warn } = await buildService({ envPrecedence: 'process' });

    expect(config.get('DESK_NAME' as never)).toBe('fromshell');
    expect(warn).not.toHaveBeenCalled();
  });

  it("without a schema, envPrecedence: 'file' keeps the .env value, without a warning", async () => {
    const { config, warn } = await buildService({ envPrecedence: 'file' });

    expect(config.get('DESK_NAME' as never)).toBe('fromfile');
    expect(warn).not.toHaveBeenCalled();
  });

  it("with a schema, the environment wins by default and with envPrecedence: 'process'", async () => {
    expect((await buildService({ schema })).config.get('desk.name' as never)).toBe('fromshell');
    expect((await buildService({ schema, envPrecedence: 'process' })).config.get('desk.name' as never)).toBe(
      'fromshell',
    );
  });

  it("with a schema, envPrecedence: 'file' lets the .env file win", async () => {
    const { config, warn } = await buildService({ schema, envPrecedence: 'file' });

    expect(config.get('desk.name' as never)).toBe('fromfile');
    expect(warn).not.toHaveBeenCalled();
  });
});
