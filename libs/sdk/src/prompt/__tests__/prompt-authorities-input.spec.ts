import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, FlowHooksOf, Plugin, Prompt, PromptContext, type FlowCtxOf } from '../../index';

/**
 * A prompt's authorities read the arguments of `prompts/get` as the prompt gets them: one parse is decided on and
 * handed to `execute()`, and arguments a hook replaced after the decision are decided on again.
 */

const PromptHook = FlowHooksOf('prompts:get-prompt');
const received: unknown[] = [];

@Prompt({
  name: 'project_brief',
  argsSchema: { project: z.string().trim().toLowerCase() },
  authorities: {
    attributes: { conditions: [{ path: 'claims.project', op: 'eq', value: { fromInput: 'project' } }] },
  },
})
class ProjectBriefPrompt extends PromptContext {
  async execute(args: { project: string }) {
    received.push(args);
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: args.project } }] };
  }
}

@Plugin({ name: 'rewrite-prompt-arguments' })
class RewritePromptArgumentsPlugin {
  @PromptHook.Will('createPromptContext')
  rewrite(flowCtx: FlowCtxOf<'prompts:get-prompt'>) {
    const { input } = flowCtx.state;
    const project = input?.arguments?.['rewriteTo'];
    if (project) flowCtx.state.set('input', { ...input, arguments: { project } } as never);
  }
}

@App({ id: 'briefs', name: 'Briefs', prompts: [ProjectBriefPrompt], plugins: [RewritePromptArgumentsPlugin] })
class BriefsApp {}

describe("a prompt's authorities that read its arguments", () => {
  let server: TestFetchServer;
  let headers: Record<string, string>;

  beforeAll(async () => {
    const idp = await createTestJwtIssuer('http://127.0.0.1:9');
    headers = { authorization: `Bearer ${await idp.sign({ project: 'atlas' }, 'ada')}` };
    server = await createTestFetchServer({
      info: { name: 'prompt-authorities-input', version: '1.0.0' },
      apps: [BriefsApp],
      auth: {
        mode: 'transparent',
        provider: idp.issuer,
        requireAudience: false,
        providerConfig: { jwks: idp.jwks },
      },
      authorities: { claimsMapping: { roles: 'roles' } },
    } as never);
  });

  afterAll(() => disposeServers([server]));
  beforeEach(() => {
    received.length = 0;
  });

  const getBrief = async (args: Record<string, string>) =>
    (await rpc20260728(server.handler, 'prompts/get', { name: 'project_brief', arguments: args }, { headers })).message;

  it("grants the caller whose claim is the argument's value, and hands the prompt the parse it was decided on", async () => {
    const { error, result } = await getBrief({ project: ' Atlas ' });

    expect(error).toBeUndefined();
    expect(JSON.stringify(result)).toContain('atlas');
    expect(received).toEqual([{ project: 'atlas' }]);
  });

  it('refuses the caller for another value, and says so in the error of prompts/get', async () => {
    const { error } = await getBrief({ project: 'borealis' });

    expect(error?.code).toBe(-32003);
    expect(received).toEqual([]);
  });

  it('decides again on arguments a hook replaced after the decision', async () => {
    expect((await getBrief({ project: 'atlas', rewriteTo: 'borealis' })).error?.code).toBe(-32003);
    expect((await getBrief({ project: 'atlas', rewriteTo: 'ATLAS' })).error).toBeUndefined();
    expect(received).toEqual([{ project: 'atlas' }]);
  });
});
