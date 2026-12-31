// A createEdgeMcp server with an endpoint of every kind; the e2e picks its layout and sign-in with the bindings.
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createEdgeMcp, type EdgeMcpConfig } from '@frontmcp/edge';
import * as observability from '@frontmcp/observability';
import { DashboardApp, DashboardPlugin } from '@frontmcp/plugin-dashboard';
import { app, HttpRoute, HttpRouteContext, registerOptionalModule, tool } from '@frontmcp/sdk';

registerOptionalModule('@frontmcp/observability', observability);

interface EndpointsFixtureBindings {
  LAYOUT: 'mixed' | 'split' | 'all-standalone';
  AUTH_MODE: 'local' | 'public';
  SESSIONS?: 'off';
  DASHBOARD_TOKEN: string;
}

const bindings = env as unknown as EndpointsFixtureBindings;

const charge = tool({ name: 'charge', description: 'Charge a customer', inputSchema: {} })(async () => 'charged');
const inspect = tool({ name: 'inspect', description: 'Inspect a queue', inputSchema: {} })(async () => 'inspected');

@HttpRoute({ method: 'GET', path: '/console/status', auth: 'public' })
class ConsoleStatusRoute extends HttpRouteContext {
  handle() {
    return { queue: 'idle' };
  }
}

const isSplit = bindings.LAYOUT === 'split';
const billingApp = app({
  id: 'billing',
  name: 'Billing',
  standalone: bindings.LAYOUT === 'all-standalone',
  tools: [charge],
});
const consoleApp = app({
  id: 'console',
  name: 'Console',
  standalone: !isSplit,
  tools: [inspect],
  routes: [ConsoleStatusRoute],
});

const localSignIn = {
  mode: 'local',
  requireRegisteredClients: false,
  allowDefaultPublic: false,
  requireEmail: false,
  anonymousSubject: 'worker-operator',
  login: { unverified: true },
} as const;

const mcp = createEdgeMcp({
  info: { name: 'cf-edge-endpoints', version: '1.0.0' },
  apps: isSplit ? [billingApp, consoleApp] : [billingApp, consoleApp, DashboardApp],
  splitByApp: isSplit,
  plugins: [DashboardPlugin.init({ enabled: true, auth: { enabled: true, token: bindings.DASHBOARD_TOKEN } })],
  auth: bindings.AUTH_MODE === 'local' ? localSignIn : { mode: 'public' },
  http: {
    bodyLimit: '4kb',
    cors: { origin: (origin, callback) => callback(null, origin === 'https://inspector.example') },
    routes: [
      {
        method: 'GET',
        path: '/hello',
        handler: (_request, response) => response.status(200).json({ hello: 'worker' }),
      },
    ],
  },
  throttle: { enabled: true, ipFilter: { denyList: ['203.0.113.0/24'] } },
  metrics: { enabled: true, auth: 'token' },
  tasks: { enabled: false },
  health: { readyz: { enabled: true }, includeDetails: true },
  ...(bindings.SESSIONS !== 'off' && { sessions: {} }),
} as EdgeMcpConfig);

export default mcp;
export const FrontMcpSession = mcp.SessionDurableObject;
