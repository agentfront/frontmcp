/**
 * call-tool flow — progressive/incremental app-level authorization
 * (checkToolAuthorization stage).
 *
 * The verified token's `authorized_apps` claim gates which apps' tools may be
 * invoked. This claim is ONLY minted when `incrementalAuth` is enabled, so:
 * - a tool whose owner app IS in `authorized_apps` is allowed,
 * - a tool whose owner app is NOT in `authorized_apps` throws
 *   AuthorizationRequiredError (the gate),
 * - a token with NO `authorized_apps` claim allows everything (default
 *   preserved — non-incremental behavior is unchanged),
 * - an incremental authorize that expands the claim to include the app makes a
 *   previously-403'd tool succeed.
 */
import 'reflect-metadata';

import { openIncrementalAuthTicketProfile, verifyIncrementalAuthTicket } from '@frontmcp/auth';

import { createMockScopeEntry, MOCK_SIGNING_SECRET } from '../../../__test-utils__';
import { incrementalTicketAudience } from '../../../auth/authorized-apps.utils';
import { AuthorizationRequiredError } from '../../../errors';
import { serverEntryOwner } from '../../../utils/lineage.utils';
import CallToolFlow from '../call-tool.flow';

const inputSchema = { parse: (v: unknown) => v } as any;
const outputSchema = { parse: (v: unknown) => v } as any;

function makeFlow(opts: {
  tool: { name: string; fullName: string; owner?: { id: string; kind?: string; ref?: unknown } };
  lineage?: Array<{ kind: string; id: string }>;
  authInfo?: Record<string, unknown>;
  apps?: Array<{ id: string; name: string; auth?: { mode: string } }>;
  incrementalAuth?: { enabled?: boolean; skippedAppBehavior?: 'anonymous' | 'require-auth' };
}): CallToolFlow {
  const auth: any = { mode: 'local' };
  if (opts.incrementalAuth) auth.incrementalAuth = opts.incrementalAuth;
  const scope = createMockScopeEntry({ auth, apps: opts.apps });
  (scope.tools as unknown as { lineageOf: () => unknown }).lineageOf = () => opts.lineage;
  const metadata = {
    name: 'tools:call-tool',
    plan: { pre: ['checkToolAuthorization'], execute: [], finalize: [] },
    inputSchema,
    outputSchema,
    access: 'authorized',
  } as any;
  const rawInput = { request: { method: 'tools/call', params: {} }, ctx: {} };
  const flow = new CallToolFlow(metadata, rawInput, scope, jest.fn(), new Map());
  flow.state.set('tool', opts.tool as any);
  if (opts.authInfo) flow.state.set('authInfo', opts.authInfo as any);
  return flow;
}

const NOTES_TOOL = { name: 'create-note', fullName: 'notes:create-note', owner: { id: 'notes', kind: 'app' } };
const TASKS_TOOL = { name: 'create-task', fullName: 'tasks:create-task', owner: { id: 'tasks', kind: 'app' } };
const SERVER_TOOL = { name: 'ping', fullName: 'server:ping', owner: serverEntryOwner };
const APPS = [
  { id: 'notes', name: 'Notes' },
  { id: 'tasks', name: 'Tasks' },
];

describe('call-tool app-level authorization (progressive/incremental)', () => {
  it('allows a tool whose owner app is in the authorized_apps claim', async () => {
    const flow = makeFlow({
      tool: NOTES_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it("goes by the apps a host's authorization holds, for an app of any id", async () => {
    const callFor = (granted: string[]) => {
      const authorizedApps = Object.fromEntries(granted.map((id) => [id, { id, toolIds: [] }]));
      return makeFlow({
        tool: { name: 'sync', fullName: 'constructor:sync', owner: { id: 'constructor', kind: 'app' } },
        apps: [...APPS, { id: 'constructor', name: 'Constructor' }],
        incrementalAuth: { enabled: true, skippedAppBehavior: 'require-auth' },
        authInfo: { extra: { authorization: { authorizedApps } } },
      }).checkToolAuthorization();
    };

    await expect(callFor(['notes', 'constructor'])).resolves.toBeUndefined();
    await expect(callFor(['notes'])).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('rejects a tool whose owner app is NOT in the authorized_apps claim (the gate)', async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });
    await expect(flow.checkToolAuthorization()).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it("seals the caller's email and name into the ticket of the auth_url", async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: {
        extra: { user: { sub: 'u1', email: 'ada@example.com', name: 'Ada Lovelace', authorized_apps: ['notes'] } },
      },
    });

    const error = (await flow
      .checkToolAuthorization()
      .catch((caught: unknown) => caught)) as AuthorizationRequiredError;
    const ticket = new URL(String(error.authUrl), 'http://localhost').searchParams.get('ticket') ?? '';
    const payload = verifyIncrementalAuthTicket(ticket, MOCK_SIGNING_SECRET);
    if (!payload) throw new Error('expected a verifiable ticket');

    expect(openIncrementalAuthTicketProfile(payload, MOCK_SIGNING_SECRET)).toEqual({
      sub: 'u1',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  it("seals the custom claims of the caller's sign-in into the ticket, not the claims the server writes", async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: {
        extra: {
          user: {
            sub: 'u1',
            iss: 'https://mcp.example.com',
            aud: 'https://mcp.example.com/mcp',
            exp: 2_000_000_000,
            iat: 1_900_000_000,
            jti: 'token-1',
            scope: 'read',
            email: 'ada@example.com',
            authorized_apps: ['notes'],
            sub_id: { format: 'opaque', id: 'u1' },
            frontmcp_server: 'demo',
            frontmcp_grant_start: 1_900_000_000,
            sid: undefined,
            org_id: 'acme',
            plan: { tier: 'pro' },
          },
        },
      },
    });

    const error = (await flow
      .checkToolAuthorization()
      .catch((caught: unknown) => caught)) as AuthorizationRequiredError;
    const ticket = new URL(String(error.authUrl), 'http://localhost').searchParams.get('ticket') ?? '';
    const payload = verifyIncrementalAuthTicket(ticket, MOCK_SIGNING_SECRET);
    if (!payload) throw new Error('expected a verifiable ticket');

    expect(openIncrementalAuthTicketProfile(payload, MOCK_SIGNING_SECRET)?.claims).toEqual({
      org_id: 'acme',
      plan: { tier: 'pro' },
    });
  });

  it('binds the ticket of the auth_url to the server and endpoint that minted it', async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });

    const error = (await flow
      .checkToolAuthorization()
      .catch((caught: unknown) => caught)) as AuthorizationRequiredError;
    const ticket = new URL(String(error.authUrl), 'http://localhost').searchParams.get('ticket') ?? '';
    const payload = verifyIncrementalAuthTicket(ticket, MOCK_SIGNING_SECRET);
    const scope = (flow as unknown as { scope: { fullPath: string; auth?: unknown } }).scope;

    expect(payload?.aud).toBe(incrementalTicketAudience(scope));
  });

  it('carries the issuer the token names for its user (sub_id) in the ticket of the auth_url', async () => {
    const subjectId = { format: 'iss_sub', iss: 'https://partner.example.com', sub: 'u1' };
    const ticketFor = async (user: Record<string, unknown>) => {
      const flow = makeFlow({
        tool: TASKS_TOOL,
        apps: APPS,
        incrementalAuth: { enabled: true },
        authInfo: { extra: { user } },
      });
      const error = (await flow
        .checkToolAuthorization()
        .catch((caught: unknown) => caught)) as AuthorizationRequiredError;
      const ticket = new URL(String(error.authUrl), 'http://localhost').searchParams.get('ticket') ?? '';
      return verifyIncrementalAuthTicket(ticket, MOCK_SIGNING_SECRET);
    };

    const named = await ticketFor({ sub: 'u1', authorized_apps: ['notes'], sub_id: subjectId });
    const otherSubject = await ticketFor({
      sub: 'u1',
      authorized_apps: ['notes'],
      sub_id: { ...subjectId, sub: 'u2' },
    });

    expect(named?.subjectIssuer).toBe('https://partner.example.com');
    expect(otherSubject).not.toHaveProperty('subjectIssuer');
  });

  it('carries who named the token user in the ticket: an issuer, this server, or none for a token naming neither', async () => {
    const ticketFor = async (user: Record<string, unknown>) => {
      const flow = makeFlow({
        tool: TASKS_TOOL,
        apps: APPS,
        incrementalAuth: { enabled: true },
        authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'], ...user } } },
      });
      const error = (await flow
        .checkToolAuthorization()
        .catch((caught: unknown) => caught)) as AuthorizationRequiredError;
      const ticket = new URL(String(error.authUrl), 'http://localhost').searchParams.get('ticket') ?? '';
      return verifyIncrementalAuthTicket(ticket, MOCK_SIGNING_SECRET);
    };

    const ofIssuer = await ticketFor({ sub_id: { format: 'iss_sub', iss: 'https://partner.example.com', sub: 'u1' } });
    const ofServer = await ticketFor({ sub_id: { format: 'opaque', id: 'u1' } });
    const ofOlderToken = await ticketFor({});

    expect(ofIssuer?.subjectOrigin).toBe('issuer');
    expect(ofServer?.subjectOrigin).toBe('server');
    expect(ofOlderToken).not.toHaveProperty('subjectOrigin');
  });

  it('names the scopes the tool asks of its auth providers in requiredScopes', async () => {
    const flow = makeFlow({
      tool: {
        ...TASKS_TOOL,
        metadata: { authProviders: ['github', { name: 'slack', scopes: ['chat:write', 'channels:read'] }] },
      } as typeof TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });

    const error = await flow.checkToolAuthorization().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AuthorizationRequiredError);
    expect((error as AuthorizationRequiredError).toMcpError()._meta['requiredScopes']).toEqual([
      'chat:write',
      'channels:read',
    ]);
  });

  it('reads the claim from the bearer token when extra.user is absent (transport-agnostic)', async () => {
    // A JWT whose payload is { authorized_apps: ['notes'] } (no signature needed
    // — checkToolAuthorization decodes already-verified claims).
    const payload = Buffer.from(JSON.stringify({ authorized_apps: ['notes'] })).toString('base64url');
    const token = `aaa.${payload}.bbb`;
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { token, extra: {} },
    });
    await expect(flow.checkToolAuthorization()).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('after incremental expansion (claim includes the app), the previously-403 tool succeeds', async () => {
    // Same tasks tool, but now the (re-minted) token grants notes + tasks.
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes', 'tasks'] } } },
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();

    // And app A (notes) still works with the same expanded token.
    const flowA = makeFlow({
      tool: NOTES_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes', 'tasks'] } } },
    });
    await expect(flowA.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it('allows a server-level tool, which belongs to no app, whatever apps the claim grants', async () => {
    const flow = makeFlow({
      tool: SERVER_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it('still gates an app whose id is the server-level owner id', async () => {
    const flow = makeFlow({
      tool: { name: 'ping', fullName: 'server:ping', owner: { id: serverEntryOwner.id, kind: 'app' } },
      apps: [...APPS, { id: serverEntryOwner.id, name: 'Server' }],
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });
    await expect(flow.checkToolAuthorization()).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('allows a tool a scope serves for itself, which belongs to no app: the job tools, and any of a split app', async () => {
    for (const id of ['_jobs', serverEntryOwner.id]) {
      const flow = makeFlow({
        tool: { name: 'list_jobs', fullName: `${id}.list_jobs`, owner: { id, kind: 'scope', ref: Symbol('scope') } },
        apps: [...APPS, { id: serverEntryOwner.id, name: 'Server' }],
        incrementalAuth: { enabled: true },
        authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
      });
      await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
    }
  });

  it("gates a tool a plugin contributes to an app by that app's grant, not by the plugin's name", async () => {
    const pluginTool = { name: 'sync', fullName: 'tasks:sync', owner: { id: 'notes', kind: 'plugin' } };
    const lineage = [
      { kind: 'scope', id: 'root' },
      { kind: 'app', id: 'tasks' },
      { kind: 'plugin', id: 'notes' },
    ];
    const grantedNotes = { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } };
    const grantedTasks = { extra: { user: { sub: 'u1', authorized_apps: ['tasks'] } } };
    const flow = (authInfo: Record<string, unknown>) =>
      makeFlow({ tool: pluginTool, lineage, apps: APPS, incrementalAuth: { enabled: true }, authInfo });

    await expect(flow(grantedNotes).checkToolAuthorization()).rejects.toBeInstanceOf(AuthorizationRequiredError);
    await expect(flow(grantedTasks).checkToolAuthorization()).resolves.toBeUndefined();
  });

  it("gates an adapter's tool by the grant of the app it is installed on", async () => {
    const adapterTool = { name: 'list', fullName: 'tasks:list', owner: { id: 'notes', kind: 'adapter' } };
    const flow = makeFlow({
      tool: adapterTool,
      lineage: [
        { kind: 'app', id: 'tasks' },
        { kind: 'adapter', id: 'notes' },
      ],
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['notes'] } } },
    });
    await expect(flow.checkToolAuthorization()).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('allows a tool a server-level plugin contributes, which belongs to no app, as a server-level tool', async () => {
    const flow = makeFlow({
      tool: { name: 'remember', fullName: 'remember', owner: { id: 'notes', kind: 'plugin' } },
      lineage: [
        { kind: 'scope', id: 'root' },
        { kind: 'plugin', id: 'notes' },
      ],
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1', authorized_apps: ['tasks'] } } },
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it('allows ALL tools when the token carries NO authorized_apps claim (default preserved)', async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      incrementalAuth: { enabled: true },
      authInfo: { extra: { user: { sub: 'u1' } } }, // no authorized_apps claim
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it('opens a public app to every token, one of an assertion grant too, unless skippedAppBehavior requires auth', async () => {
    const callWith = (skippedAppBehavior?: 'require-auth') =>
      makeFlow({
        tool: TASKS_TOOL,
        apps: [APPS[0], { ...APPS[1], auth: { mode: 'public' } }],
        incrementalAuth: { enabled: true, ...(skippedAppBehavior && { skippedAppBehavior }) },
        authInfo: {
          extra: {
            user: { sub: 'u1', authorized_apps: ['notes'], gty: 'urn:ietf:params:oauth:grant-type:jwt-bearer' },
          },
        },
      }).checkToolAuthorization();

    await expect(callWith()).resolves.toBeUndefined();
    await expect(callWith('require-auth')).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('skips the check entirely when there is no auth context at all (public)', async () => {
    const flow = makeFlow({
      tool: TASKS_TOOL,
      apps: APPS,
      authInfo: undefined,
    });
    await expect(flow.checkToolAuthorization()).resolves.toBeUndefined();
  });

  it('the gate error carries the AUTHORIZATION_REQUIRED shape (code + _meta)', () => {
    const err = new AuthorizationRequiredError({
      appId: 'tasks',
      toolId: 'tasks:create-task',
      authUrl: '/oauth/authorize?app=tasks',
    });
    expect(err.code).toBe('AUTHORIZATION_REQUIRED');
    expect(err.statusCode).toBe(403);
    const mcp = err.toMcpError();
    expect(mcp.isError).toBe(true);
    expect(mcp._meta).toEqual(
      expect.objectContaining({ code: 'AUTHORIZATION_REQUIRED', app: 'tasks', authUrl: '/oauth/authorize?app=tasks' }),
    );
    expect(mcp.content[0].text).toBe('Authorize tasks to use tasks:create-task: /oauth/authorize?app=tasks');
  });
});
