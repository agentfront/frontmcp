import { z } from '@frontmcp/lazy-zod';
import {
  App,
  Flow,
  FlowBase,
  FlowHooksOf,
  httpInputSchema,
  HttpJsonSchema,
  httpRespond,
  Provider,
  ProviderScope,
  Tool,
  ToolContext,
  type FlowPlan,
  type FlowRunOptions,
} from '@frontmcp/sdk';

const plan = { execute: ['answer'] } as const satisfies FlowPlan<string>;
const deskInput = z.object({ ticket: z.string() });
const deskOutput = z.object({ ticket: z.string(), owner: z.string(), visit: z.number(), directory: z.string() });
const noState = z.object({});

declare global {
  interface ExtendFlows {
    'flows-config:status-page': FlowRunOptions<
      StatusPageFlow,
      typeof plan,
      typeof httpInputSchema,
      typeof HttpJsonSchema,
      typeof noState
    >;
    'flows-config:ticket-owner': FlowRunOptions<
      TicketOwnerFlow,
      typeof plan,
      typeof deskInput,
      typeof deskOutput,
      typeof noState
    >;
  }
}

@Provider({ name: 'DeskTeam' })
export class DeskTeam {
  readonly name = 'desk-team';
}

let visits = 0;

/** Built per request: an app flow reads it with `this.get()` like the app's tools do. */
@Provider({ name: 'DeskVisit', scope: ProviderScope.CONTEXT })
export class DeskVisit {
  readonly number = ++visits;
}

/** The server provides it globally and the app per request: an app flow reads the server's. */
export class DeskDirectory {
  constructor(readonly source: string) {}
}

/** Registered by `@FrontMcp({ flows })` and mounted on the HTTP server. */
@Flow({
  name: 'flows-config:status-page',
  plan,
  inputSchema: httpInputSchema,
  outputSchema: HttpJsonSchema,
  access: 'public',
  middleware: { method: 'GET', path: '/flows-config/status' },
})
export class StatusPageFlow extends FlowBase<'flows-config:status-page'> {
  @(FlowHooksOf('flows-config:status-page').Stage('answer'))
  async answer() {
    this.respond(httpRespond.json({ status: 'up', registeredBy: 'FrontMcp.flows' }));
  }
}

/** Registered by `@App({ flows })`: its stage reads the app's providers, a per-request one included. */
@Flow({
  name: 'flows-config:ticket-owner',
  plan,
  inputSchema: deskInput,
  outputSchema: deskOutput,
  access: 'authorized',
})
export class TicketOwnerFlow extends FlowBase<'flows-config:ticket-owner'> {
  @(FlowHooksOf('flows-config:ticket-owner').Stage('answer'))
  async answer() {
    this.respond({
      ticket: this.input.ticket,
      owner: this.get(DeskTeam).name,
      visit: this.get(DeskVisit).number,
      directory: this.get(DeskDirectory).source,
    });
  }
}

@Tool({ name: 'ticket_owner', description: 'Runs the app flow that names a ticket owner', inputSchema: {} })
export class TicketOwnerTool extends ToolContext {
  async execute() {
    return await this.scope.runFlowForOutput('flows-config:ticket-owner', { ticket: 'T-7' });
  }
}

@App({
  id: 'desk',
  name: 'desk',
  providers: [
    DeskTeam,
    DeskVisit,
    {
      name: 'AppDeskDirectory',
      provide: DeskDirectory,
      scope: ProviderScope.CONTEXT,
      useFactory: () => new DeskDirectory('app'),
    },
  ],
  tools: [TicketOwnerTool],
  flows: [TicketOwnerFlow],
})
export class DeskApp {}
