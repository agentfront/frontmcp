/**
 * `@FrontMcp({ flows })` and `@App({ flows })` register custom flows at startup: the server's with the server's
 * providers, an app's with that app's.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Flow, FlowBase, FlowHooksOf, LogLevel, Provider, ProviderScope, type FlowPlan } from '../../common';
import { FlowOwnerConflictError } from '../../errors';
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

const requestFlowName = 'e2e:desk-request' as const;
let requestsBuilt = 0;

@Provider({ name: 'DeskRequest', scope: ProviderScope.CONTEXT })
class DeskRequest {
  readonly number = ++requestsBuilt;
}

@Flow({ name: requestFlowName, plan, inputSchema: z.object({}), access: 'public' } as never)
class DeskRequestFlow extends FlowBase<never> {
  @(FlowHooksOf(requestFlowName as never).Stage('answer' as never))
  async answer() {
    this.respond({ request: this.get(DeskRequest).number } as never);
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  providers: [DeskOwner, DeskRequest],
  flows: [DeskOwnerFlow, DeskRequestFlow],
})
class DeskApp {}

@App({ id: 'other-desk', name: 'Other Desk', providers: [DeskOwner], flows: [DeskOwnerFlow] })
class OtherDeskApp {}

const clerkFlowName = 'e2e:desk-clerk' as const;

class DeskClerk {
  constructor(readonly who: string) {}
}

@Flow({ name: clerkFlowName, plan, inputSchema: z.object({}), access: 'public' } as never)
class DeskClerkFlow extends FlowBase<never> {
  @(FlowHooksOf(clerkFlowName as never).Stage('answer' as never))
  async answer() {
    this.respond({ clerk: this.get(DeskClerk).who } as never);
  }
}

@App({
  id: 'clerk-desk',
  name: 'Clerk Desk',
  providers: [
    { name: 'AppDeskClerk', provide: DeskClerk, scope: ProviderScope.CONTEXT, useFactory: () => new DeskClerk('app') },
  ],
  flows: [DeskClerkFlow],
})
class ClerkDeskApp {}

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

  it("runs a flow @App registered with the app's per-request providers, built for each run", async () => {
    const first = (await scope.runFlowForOutput(requestFlowName as never, {} as never)) as { request: number };
    const second = (await scope.runFlowForOutput(requestFlowName as never, {} as never)) as { request: number };

    expect(first.request).toBeGreaterThan(0);
    expect(second.request).not.toBe(first.request);
  });

  it.each([
    ['two apps', { apps: [DeskApp, OtherDeskApp] }, /registered for app "desk", so app "other-desk"/],
    ['an app and the server', { apps: [DeskApp], flows: [DeskOwnerFlow] }, /registered for the server, so app "desk"/],
  ])('refuses one flow class declared by %s', async (_label, config, message) => {
    const failure = FrontMcpInstance.createForGraph({
      info: { name: 'flows-config-owners', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      ...config,
    } as never);

    await expect(failure).rejects.toThrow(FlowOwnerConflictError);
    await expect(failure).rejects.toThrow(message);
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

  it("resolves a token the server provides globally to the server's instance in an app's flow", async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'flows-config-clerk', version: '1.0.0' },
      apps: [ClerkDeskApp],
      providers: [{ name: 'ServerDeskClerk', provide: DeskClerk, useValue: new DeskClerk('server') }],
      logging: { level: LogLevel.Off },
    } as never);
    const clerkScope = instance.getScopes()[0] as Scope;
    try {
      await expect(clerkScope.runFlowForOutput(clerkFlowName as never, {} as never)).resolves.toEqual({
        clerk: 'server',
      });
    } finally {
      await clerkScope.dispose();
    }
  });

  it("resolves a per-request token only the app provides to the app's instance in its flow", async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'flows-config-clerk-app', version: '1.0.0' },
      apps: [ClerkDeskApp],
      logging: { level: LogLevel.Off },
    } as never);
    const clerkScope = instance.getScopes()[0] as Scope;
    try {
      await expect(clerkScope.runFlowForOutput(clerkFlowName as never, {} as never)).resolves.toEqual({ clerk: 'app' });
    } finally {
      await clerkScope.dispose();
    }
  });
});
