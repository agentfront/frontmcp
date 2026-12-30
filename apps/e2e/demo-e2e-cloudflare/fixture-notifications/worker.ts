// Sessions, background tasks and requests without a session, each in a place of its own, that tell the open streams of
// the others what happens.
import 'reflect-metadata';

import { createEdgeMcp } from '@frontmcp/edge';
import {
  App,
  AsyncProvider,
  Duty,
  event,
  ProviderScope,
  PublicMcpError,
  Resource,
  ResourceContext,
  ScopeEntry,
  Tool,
  ToolContext,
  z,
} from '@frontmcp/sdk';
import { createStorage, startSharedWork } from '@frontmcp/utils';

@Tool({
  name: 'export',
  description: 'Tells its progress, waits, then answers',
  inputSchema: { ms: z.number() },
  outputSchema: { user: z.string() },
  execution: { taskSupport: 'required' },
})
class ExportTool extends ToolContext {
  async execute({ ms }: { ms: number }) {
    await this.progress(1, 2, 'half');
    await this.notify('the first half is written');
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { user: String(this.context.authInfo.user?.sub) };
  }
}

@Resource({ name: 'board', uri: 'desk://board' })
class BoardResource extends ResourceContext {
  async execute() {
    return 'the board';
  }
}

@Tool({ name: 'rename_board', description: 'Tells that the board changed', inputSchema: {} })
class RenameBoardTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated('desk://board');
    return { renamed: true };
  }
}

@Resource({ name: 'archive', uri: 'desk://archive' })
class ArchiveResource extends ResourceContext {
  async execute() {
    return 'the archive';
  }
}

@Tool({
  name: 'sort_archive',
  description: 'Tells that the archive changed, in work for every caller',
  inputSchema: {},
})
class SortArchiveTool extends ToolContext {
  async execute() {
    await startSharedWork(async () => this.notifyResourceUpdated('desk://archive'));
    return { sorted: true };
  }
}

let server: ScopeEntry | undefined;
const ServerOfDuties = AsyncProvider({
  provide: Symbol('ServerOfDuties'),
  name: 'ServerOfDuties',
  scope: ProviderScope.GLOBAL,
  inject: () => [ScopeEntry] as const,
  useFactory: (scope: ScopeEntry) => (server = scope),
});

@Duty({ name: 'archive', every: '1h', scope: 'cluster' })
class ArchiveDuty {
  run() {
    server?.resources.notifyContentChanged('desk://archive');
  }
}

/** Who gave up reading orders, for every isolate. */
const formerReaders = () => createStorage({ type: 'cloudflare-durable-object', fallback: 'error' });

const orderPlaced = event({
  name: 'order.placed',
  payloadSchema: { orderId: z.string() },
  async authorize() {
    if (await (await formerReaders()).exists(`former-reader:${this.authInfo.user?.sub}`)) {
      throw new PublicMcpError('No longer a reader of orders', 'NOT_A_READER', 403);
    }
  },
});

@Tool({
  name: 'place_order',
  description: 'Publishes order.placed to every reader, or to its caller alone',
  inputSchema: { orderId: z.string(), forMe: z.boolean().default(false) },
})
class PlaceOrderTool extends ToolContext {
  async execute({ orderId, forMe }: { orderId: string; forMe: boolean }) {
    const audience = forMe ? { sub: this.context.authInfo.user?.sub } : undefined;
    await this.events.publish(orderPlaced, { orderId }, { audience });
    return { placed: orderId };
  }
}

@Tool({ name: 'stop_reading', description: 'Gives up reading orders', inputSchema: {} })
class StopReadingTool extends ToolContext {
  async execute() {
    await (await formerReaders()).set(`former-reader:${this.context.authInfo.user?.sub}`, 'yes');
    return { stopped: true };
  }
}

@App({
  id: 'cf-notifications-app',
  name: 'cf-notifications-app',
  tools: [ExportTool, RenameBoardTool, SortArchiveTool, PlaceOrderTool, StopReadingTool],
  events: [orderPlaced],
  resources: [BoardResource, ArchiveResource],
  providers: [ServerOfDuties, ArchiveDuty],
})
class CfNotificationsApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-notifications-fixture', version: '1.0.0' },
  apps: [CfNotificationsApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key', 'other-desk-key', 'third-desk-key'] },
  tasks: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  events: {
    webhook: { enabled: false },
    push: { heartbeatMs: 200 },
    subscriptions: { maxPerPrincipal: 2, reauthorizeEveryMs: 200 },
  },
  sessions: {},
  runs: {},
  notifications: {},
  clock: { store: { type: 'cloudflare-durable-object' } },
});

/** Takes so long over a change of the archive that the call which announced it ends before. */
export class FrontMcpHub extends mcp.HubDurableObject {
  override async fetch(request: Request): Promise<Response> {
    const isOfArchive = (await request.clone().text()).includes('desk://archive');
    if (isOfArchive) await new Promise((resolve) => setTimeout(resolve, 8_000));
    return super.fetch(request);
  }
}

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
export const FrontMcpRun = mcp.RunDurableObject;
export const FrontMcpSession = mcp.SessionDurableObject;
