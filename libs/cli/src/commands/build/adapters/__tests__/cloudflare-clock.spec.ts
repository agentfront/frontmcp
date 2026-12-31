// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-clock.spec.ts
// deployments[].clock: the Cron Trigger that starts the work no request starts.

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { frontmcpConfigSchema } from '../../../../config/frontmcp-config.schema';
import { cloudflareAdapter } from '../cloudflare';

const store = { type: 'cloudflare-d1' };
const deploymentWith = (clock: object) => ({ target: 'cloudflare', clock }) as DeploymentTarget;
const everyMinute = deploymentWith({ store });
const merged = (content: string, deployment = everyMinute) =>
  cloudflareAdapter.mergeConfig?.(content, '/project', deployment, '/project/dist/cloudflare')?.content as string;

describe('cloudflare entry with a clock', () => {
  it('exports scheduled(), which hands the call to the Worker with its env in place', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', everyMinute);

    expect(entry).toContain(
      'const worker = createDecoratedWorker({ clock: {"store":{"type":"cloudflare-d1"}}, bridgeEnv: bridgeEnvToProcess });',
    );
    expect(entry).toContain(
      '  async scheduled(event, env, ctx) {\n    bridgeEnvToProcess(env);\n    await worker.scheduled(event, env, ctx);\n  },\n};\n',
    );
  });

  it('exports no scheduled() without one', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', { target: 'cloudflare', sessions: {} });

    expect(entry).not.toContain('scheduled');
  });
});

describe('cloudflare wrangler.toml with a clock', () => {
  it('writes its Cron Trigger, every minute unless the config says otherwise', () => {
    const config = (clock: object) => cloudflareAdapter.getConfig?.('/project', deploymentWith(clock), '/project/dist');

    expect(config({ store })).toContain('\n[triggers]\ncrons = ["* * * * *"]\n');
    expect(config({ store, cron: '*/5 * * * *' })).toContain('\n[triggers]\ncrons = ["*/5 * * * *"]\n');
  });

  it('changes nothing in a file that has the trigger, also among others', () => {
    const own = '[triggers]\ncrons = [\n  "0 3 * * *", # nightly\n  "* * * * *",\n]\n';
    const content = merged(`name = "desk"\n\n${own}`);

    expect(content).toContain(own);
    expect(content.match(/crons/g)).toHaveLength(1);
    expect(merged(content)).toBe(content);
  });

  it.each([
    ['triggers = { crons = ["* * * * *", "0 3 * * *"] }\n'],
    ['triggers.crons = ["* * * * *"]\n'],
    ["[triggers]\ncrons = ['* * * * *'] # the clock\n"],
  ])('finds the trigger in %j', (triggers) => {
    const content = merged(`name = "desk"\n${triggers}`);

    expect(content).toContain(triggers);
    expect(content.match(/crons/g)).toHaveLength(1);
  });

  it('names an environment whose own triggers are without it', () => {
    const environments = [
      '[env.production.triggers]\ncrons = [\n  # "* * * * *",\n  "0 3 * * *",\n]\n',
      '[env.staging]\nname = "desk-staging"\ntriggers = { crons = ["0 4 * * *"] }\n',
      '[env.preview.triggers]\ncrons = ["* * * * *"]\n',
      '[env.local.vars]\nMODE = "local"\n',
      '[env.night]\ntriggers.crons = ["0 1 * * *"]\n',
    ];
    const dotted = 'env.dotted.triggers.crons = ["0 5 * * *"]\nenv.right.triggers.crons = ["* * * * *"]\n';
    const { warnings } = cloudflareAdapter.mergeConfig?.(
      `name = "desk"\n${dotted}\n${environments.join('\n')}`,
      '/project',
      everyMinute,
      '/project/dist/cloudflare',
    ) ?? { warnings: [] };

    const clockWarnings = warnings.filter((warning) => warning.includes('deployments[].clock'));
    expect(clockWarnings).toEqual(
      ['dotted', 'production', 'staging', 'night'].map((name) =>
        expect.stringContaining(`The environment "${name}" of wrangler.toml declares its triggers without "* * * * *"`),
      ),
    );
  });

  it.each([
    ['a table that has it in a comment', '[triggers]\ncrons = [\n  # "* * * * *",\n  "0 3 * * *",\n]\n'],
    ['a table with a comment behind', '[triggers]\ncrons = ["0 3 * * *"] # not "* * * * *"\n'],
    ['a table without it', '[triggers]\ncrons = ["0 3 * * *"]\n'],
    ['an empty table', '[triggers]\n'],
    ['an inline value', 'triggers = { crons = ["0 3 * * *"] }\n'],
    ['a dotted key', 'triggers.crons = ["0 3 * * *"]\n'],
  ])('asks the host to add it when the file declares its triggers as %s', (_label, triggers) => {
    expect(() => merged(`name = "desk"\n${triggers}`)).toThrow(
      'deployments[].clock needs the Cron Trigger "* * * * *", and wrangler.toml declares its triggers without it. Add',
    );
  });
});

describe('deployments[].clock in frontmcp.config', () => {
  const parse = (clock: object) =>
    frontmcpConfigSchema.safeParse({ name: 'desk', deployments: [{ target: 'cloudflare', clock }] });

  it.each([
    [{ store }],
    [{ store: { type: 'cloudflare-d1', cloudflareD1: { binding: 'DESK_DB' } }, cron: '*/5 8-18 * * MON-FRI' }],
    [{ store: { type: 'cloudflare-durable-object' } }],
  ])('takes %j', (clock) => {
    expect(parse(clock).success).toBe(true);
  });

  it.each([
    ['no store', {}],
    ['a store without compare-and-set', { store: { type: 'cloudflare-kv' } }],
    ['an expression with seconds', { store, cron: '0 * * * * *' }],
    ['an expression that ends its string', { store, cron: '* * * * *"]\nx = ["' }],
    ['an unknown key', { store, every: 5 }],
  ])('refuses %s', (_label, clock) => {
    expect(parse(clock).success).toBe(false);
  });
});
