// An ES-module project: it imports @frontmcp/observability's ESM build, while the SDK require()s its CommonJS
// build to render /metrics. Prints the /metrics scrape after counting 3 orders. Run with plain `node`.
// `EDGE_RUNTIME=1` creates the handler as an edge isolate does; `METRICS_AUTH=unset` leaves metrics.auth out.
import 'reflect-metadata';

import { createCounter } from '@frontmcp/observability';
import { App, FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

class DeskApp {}
App({ id: 'desk', name: 'Desk' })(DeskApp);

if (process.env.EDGE_RUNTIME === '1') globalThis.EdgeRuntime = 'edge-runtime';

const handler = await FrontMcpInstance.createFetchHandler({
  info: { name: 'esm-metrics', version: '1.0.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Off },
  metrics: { enabled: true, ...(process.env.METRICS_AUTH !== 'unset' && { auth: 'public' }) },
});

createCounter('desk_esm_orders_total', 'Orders counted in an ES-module project').inc(3);

const response = await handler(new Request('http://localhost/metrics'));
process.stdout.write(await response.text());
process.exit(0);
