/**
 * `@FrontMcp({ flows })` and `@App({ flows })` register custom flows at startup: the server's with the server's
 * providers, an app's with that app's.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Flow, FlowBase, FlowHooksOf, LogLevel, Provider, type FlowPlan } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';

const plan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const serverFlowName = 'e2e:server-greeting' as const;
const appFlowName = 'e2e:desk-owner' as const;

@Provider({ name: 'DeskOwner' })
class DeskOwner {
  readonly name = 'desk-team';
}

@Flow({ name: serverFlowName, plan, inputSchema: z.object({ who: z.string() }), access: 'public' } as never)
class ServerGreetingFlow extends FlowBase<never> {
  @(FlowHooksOf(serverFlowName as never).Stage('answer' as never))
  async answer() {
    this.respond({ greeting: `hello ${(this.input as { who: string }).who}` } as never);
  }
}

@Flow({ name: appFlowName, plan, inputSchema: z.object({}), access: 'public' } as never)
class DeskOwnerFlow extends FlowBase<never> {
  @(FlowHooksOf(appFlowName as never).Stage('answer' as never))
  async answer() {
    this.respond({ owner: this.get(DeskOwner).name } as never);
  }
}

@App({ id: 'desk', name: 'Desk', providers: [DeskOwner], flows: [DeskOwnerFlow] })
class DeskApp {}

describe('flows in the server and app config', () => {
  let scope: Scope;

  beforeAll(async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'flows-config', version: '1.0.0' },
      apps: [DeskApp],
      flows: [ServerGreetingFlow],
      logging: { level: LogLevel.Off },
    });
    scope = instance.getScopes()[0] as Scope;
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it('runs a flow @FrontMcp registered', async () => {
    await expect(scope.runFlowForOutput(serverFlowName as never, { who: 'ana' } as never)).resolves.toEqual({
      greeting: 'hello ana',
    });
  });

  it("runs a flow @App registered, with the app's providers", async () => {
    await expect(scope.runFlowForOutput(appFlowName as never, {} as never)).resolves.toEqual({ owner: 'desk-team' });
  });

  it('refuses a class that is not a @Flow', async () => {
    class NotAFlow {}

    await expect(
      FrontMcpInstance.createForGraph({
        info: { name: 'flows-config-invalid', version: '1.0.0' },
        apps: [],
        flows: [NotAFlow as never],
        logging: { level: LogLevel.Off },
      }),
    ).rejects.toThrow('flows items must be classes annotated with @Flow()');
  });
});
