/**
 * E2E: `availableWhen.provider` in a Cloudflare Worker (workerd). The bundle `wrangler deploy` would upload runs with
 * the settings that decide what the Worker finds in `process.env`: nothing there names the provider.
 */
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { CodecallWorker as FixtureWorker } from './helpers/codecall-worker';

const LISTS = {
  tools: 'tools/list',
  resources: 'resources/list',
  prompts: 'prompts/list',
  skills: 'skills/list',
  events: 'events/list',
};

/** What each list holds where the provider is `provider`; a skill's SKILL.md is a resource too. */
function entriesOf(provider: string): Record<string, string[]> {
  return {
    tools: [`tool_${provider}`],
    resources: [`resource_${provider}`, `skill-${provider}`],
    prompts: [`prompt_${provider}`],
    skills: [`skill-${provider}`],
    events: [`event.${provider}`],
  };
}

describe('availableWhen.provider on Cloudflare Workers (workerd)', () => {
  let bundle: string;
  let worker: Miniflare | undefined;

  beforeAll(async () => {
    const built = await FixtureWorker.start('fixture-provider');
    bundle = built.bundle;
    await built.stop();
  }, 170000);

  afterEach(async () => {
    await worker?.dispose();
    worker = undefined;
  });

  function startWorker(processEnvFlag: string, bindings: Record<string, string> = {}): Miniflare {
    return new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: bundle,
        compatibilityDate: '2024-09-23',
        compatibilityFlags: ['nodejs_compat', processEnvFlag],
        bindings,
        handleStructuredLogs: () => undefined,
      }),
    );
  }

  async function request(running: Miniflare, method: string, params: Record<string, unknown> = {}) {
    const response = await running.dispatchFetch('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await response.text();
    const data = text.split('\n').find((line) => line.startsWith('data:'));
    return JSON.parse(data ? data.slice('data:'.length) : text);
  }

  async function offeredEntries(running: Miniflare): Promise<Record<string, string[]>> {
    const offered: Record<string, string[]> = {};
    for (const [kind, method] of Object.entries(LISTS)) {
      const { result, error } = await request(running, method);
      if (!result) throw new Error(`${method} failed: ${JSON.stringify(error)}`);
      offered[kind] = result[kind].map(
        (entry: { name?: string; frontmatter?: { name: string } }) => entry.name ?? entry.frontmatter?.name,
      );
    }
    return offered;
  }

  it.each(['nodejs_compat_populate_process_env', 'nodejs_compat_do_not_populate_process_env'])(
    'offers the entries of the provider cloudflare with %s',
    async (processEnvFlag) => {
      worker = startWorker(processEnvFlag);

      expect(await offeredEntries(worker)).toEqual(entriesOf('cloudflare'));
      const { result } = await request(worker, 'tools/call', { name: 'tool_cloudflare', arguments: {} });
      expect(result.structuredContent).toEqual({ provider: 'cloudflare' });
    },
  );

  it('offers the entries of the provider that FRONTMCP_PROVIDER names in [vars]', async () => {
    worker = startWorker('nodejs_compat_populate_process_env', { FRONTMCP_PROVIDER: 'bare' });

    expect(await offeredEntries(worker)).toEqual(entriesOf('bare'));
  });
});
