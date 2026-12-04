import {
  App,
  Provider,
  ScopeEntry,
  Tool,
  ToolContext,
  type OnBootstrap,
  type OnReady,
  type OnShutdown,
} from '@frontmcp/sdk';
import { writeFile } from '@frontmcp/utils';

const journal: string[] = [];

/** Writes each phase to the file `SHARED_LIFECYCLE_LOG` names, so the test reads them after the server exits. */
async function record(phase: string): Promise<void> {
  journal.push(phase);
  const path = process.env['SHARED_LIFECYCLE_LOG'];
  if (path) await writeFile(path, JSON.stringify(journal));
}

let pools = 0;

/** A server provider: one instance for every endpoint (2.0). */
@Provider({ name: 'ConnectionPool' })
export class ConnectionPool implements OnBootstrap, OnReady, OnShutdown {
  readonly id = `pool-${++pools}`;

  onBootstrap(): Promise<void> {
    return record(`bootstrap:${this.id}`);
  }

  onReady(): Promise<void> {
    return record(`ready:${this.id}`);
  }

  onShutdown(): Promise<void> {
    return record(`shutdown:${this.id}`);
  }
}

let caches = 0;

export class EndpointCache {
  readonly id = `cache-${++caches}`;

  constructor(readonly endpoint: string) {}
}

/**
 * Kept per endpoint with `perEndpoint: true`: it reads the endpoint's own `ScopeEntry` (a factory, since `tsx` emits
 * no constructor metadata).
 */
export const endpointCacheProvider = {
  name: 'EndpointCache',
  provide: EndpointCache,
  perEndpoint: true,
  inject: () => [ScopeEntry] as const,
  useFactory: (scope: ScopeEntry) => new EndpointCache(scope.id),
};

/** Which instances an endpoint's tool sees. */
function seen(context: ToolContext) {
  const cache = context.get(EndpointCache);
  return { pool: context.get(ConnectionPool).id, cache: cache.id, endpoint: cache.endpoint };
}

@Tool({ name: 'main-instances', description: 'The server providers the main endpoint sees', inputSchema: {} })
class MainInstancesTool extends ToolContext {
  async execute() {
    return seen(this);
  }
}

@Tool({ name: 'admin-instances', description: 'The server providers the admin endpoint sees', inputSchema: {} })
class AdminInstancesTool extends ToolContext {
  async execute() {
    return seen(this);
  }
}

@App({ id: 'main', name: 'Main', tools: [MainInstancesTool] })
export class MainApp {}

@App({ id: 'admin', name: 'Admin', standalone: true, tools: [AdminInstancesTool] })
export class AdminApp {}
