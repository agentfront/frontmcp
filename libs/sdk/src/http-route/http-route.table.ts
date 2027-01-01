import {
  LoopbackTokenAuth,
  peopleAuthOptionsSchema,
  StoredLoopbackTokenAuth,
  type AuthoritiesMetadata,
  type PeopleStartupToken,
} from '@frontmcp/auth';
import { ProviderScope } from '@frontmcp/di';
import { isEdgeRuntime, type SqliteAdapterOptions } from '@frontmcp/utils';

import {
  allowsPublicAccess,
  HTTP_ROUTE_PATH_MESSAGE,
  httpRouteMetadataOf,
  isHttpRoutePath,
  isPublicMode,
  type AppEntry,
  type HttpRouteAuth,
  type HttpRouteCtorArgs,
  type HttpRouteInterface,
  type HttpRouteMethod,
  type HttpRouteSseOptions,
  type ProviderRegistryInterface,
} from '../common';
import { questionInboxRoutes } from '../elicitation/questions/question-inbox.routes';
import { InvalidHttpRouteError, InvalidPeopleAuthOptionsError } from '../errors';
import { matchRoutePath } from '../flows/flow.http-path';
import { assertEntryAuthorities } from '../front-mcp/authorities-rules.check';
import { servedHealthPaths } from '../health/health.routes';
import { refuseClassHooks } from '../hooks/entry-class-hooks';
import type { Scope } from '../scope/scope.instance';
import { assertNotReserved, computeReservedPaths } from '../server/custom-routes.helper';
import { webhookWorkflows } from '../workflow/trigger/workflow-triggers';
import { workflowWebhookRoutes, type WorkflowWebhookRoute } from '../workflow/trigger/workflow-webhook.routes';
import { openPeopleSessionStore, openPeopleSignInStore, peopleStoreBackend } from './people-session-store';
import type { SseRouteStream } from './sse-route.stream';

export interface HttpRouteEntry {
  method: HttpRouteMethod;
  path: string;
  auth: HttpRouteAuth;
  authorities?: AuthoritiesMetadata;
  /** A `'bearer'` route that also serves callers the server's auth admits as anonymous. */
  allowAnonymous: boolean;
  sse?: Required<HttpRouteSseOptions>;
  target: new (args: HttpRouteCtorArgs) => HttpRouteInterface;
  providers: ProviderRegistryInterface;
  /** The app that declares the route, whose grant a bearer caller needs; undefined for the server's own routes. */
  app?: AppEntry;
  /** On the MCP endpoint's own path, where a GET asking for an event stream or naming a session stays the endpoint's. */
  sharesMcpPath: boolean;
}

export interface HttpRouteRequest {
  method: string;
  path: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
}

function header(request: HttpRouteRequest, name: string): string {
  const value = request.headers[name];
  return (Array.isArray(value) ? value.join(',') : value) ?? '';
}

function isMcpStreamRequest(request: HttpRouteRequest): boolean {
  return header(request, 'accept').includes('text/event-stream') || header(request, 'mcp-session-id') !== '';
}

/** A scope's `@HttpRoute`s, matched by method and path, and the SSE streams they hold open. */
export class HttpRouteTable {
  private readonly streams = new Set<SseRouteStream>();

  constructor(
    readonly routes: readonly HttpRouteEntry[],
    readonly people?: LoopbackTokenAuth,
  ) {}

  match(request: HttpRouteRequest): { route: HttpRouteEntry; params: Record<string, string> } | undefined {
    const method = request.method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const params = matchRoutePath(route.path, request.path);
      if (!params || (route.sharesMcpPath && isMcpStreamRequest(request))) continue;
      return { route, params };
    }
    return undefined;
  }

  track(stream: SseRouteStream): void {
    this.streams.add(stream);
  }

  untrack(stream: SseRouteStream): void {
    this.streams.delete(stream);
  }

  closeStreams(): void {
    for (const stream of [...this.streams]) stream.close();
  }
}

/** Per server, the people auth its first scope makes; its other scopes wait for that one. */
const peopleAuthByServer = new WeakMap<object, Promise<LoopbackTokenAuth>>();

function stderrIsTerminal(): boolean {
  return typeof process !== 'undefined' && process.stderr?.isTTY === true;
}

/** Print the sign-in token on stderr, as `startupToken` says: by default only while stderr is a terminal. */
function printSignInToken(token: string, startupToken: PeopleStartupToken | undefined, logger: Scope['logger']): void {
  if (startupToken === 'off') return;
  if (startupToken !== 'stderr' && !stderrIsTerminal()) {
    logger.info(
      "The people sign-in token is not printed, since stderr is not a terminal: make sign-in codes with createCode(), or set http.auth.people.startupToken: 'stderr'",
    );
    return;
  }
  const message =
    `[frontmcp] people sign-in token: ${token}\n` +
    '[frontmcp] It is shown only once. Exchange it for a one-time sign-in link: ' +
    'POST /_frontmcp/people/code with "Authorization: Bearer <token>".\n';
  if (typeof process !== 'undefined' && typeof process.stderr?.write === 'function') process.stderr.write(message);
  else console.warn(message);
}

const CODES_WITHOUT_SHARED_STORE =
  'createCode({ subject }), which works only where one Durable Object serves every request; otherwise keep the ' +
  'questions in D1 or a Durable Object store (elicitation.persistent.storage)';

/** Says that the sign-in token is not printed where stderr is a log, and which method makes codes there. */
function sayTokenIsNotPrinted(startupToken: PeopleStartupToken | undefined, makeCode: string, logger: Scope['logger']) {
  if (startupToken === 'off') return;
  const message = `The people sign-in token is not printed, since stderr is a log here: make sign-in codes with ${makeCode}`;
  if (startupToken === 'stderr') logger.warn(message);
  else logger.info(message);
}

async function createPeopleAuth(
  scope: Scope,
  option: unknown,
  sqlite: SqliteAdapterOptions | undefined,
): Promise<LoopbackTokenAuth> {
  const parsed = peopleAuthOptionsSchema().safeParse(option);
  if (!parsed.success) throw new InvalidPeopleAuthOptionsError(parsed.error.issues.map((issue) => issue.message));
  const { logger } = scope;
  const cloudflareStorage = scope.persistentQuestions?.cloudflareStorage;
  if (cloudflareStorage) {
    if (parsed.data.store === false) {
      throw new InvalidPeopleAuthOptionsError([
        'store: false keeps sign-ins in the memory of one isolate, so nobody could answer the questions in ' +
          `${cloudflareStorage.type}: leave store out`,
      ]);
    }
    const signIns = await openPeopleSignInStore(cloudflareStorage, scope.metadata.info.name);
    scope.onDispose(() => signIns.close());
    sayTokenIsNotPrinted(parsed.data.startupToken, 'await issueCode({ subject })', logger);
    return new StoredLoopbackTokenAuth(parsed.data, signIns.store);
  }
  const kept = await openPeopleSessionStore(
    parsed.data,
    { redis: scope.metadata.redis, sqlite, tokenStorage: scope.auth?.tokenStorageAdapter },
    scope.metadata.info.name,
    logger,
  );
  const auth = kept
    ? new LoopbackTokenAuth(parsed.data, {
        store: kept.store,
        onError: (message, error) => logger.warn(message, error),
      })
    : new LoopbackTokenAuth(parsed.data);
  if (kept) {
    scope.onDispose(async () => {
      await auth.flush();
      await kept.close();
    });
  }
  const token = auth.takeToken();
  if (isEdgeRuntime()) sayTokenIsNotPrinted(parsed.data.startupToken, CODES_WITHOUT_SHARED_STORE, logger);
  else if (token) printSignInToken(token, parsed.data.startupToken, logger);
  return auth;
}

async function peopleAuthFor(
  scope: Scope,
  server: object,
  option: unknown,
  sqlite: SqliteAdapterOptions | undefined,
): Promise<LoopbackTokenAuth> {
  let pending = peopleAuthByServer.get(server);
  if (!pending) {
    pending = createPeopleAuth(scope, option, sqlite);
    peopleAuthByServer.set(server, pending);
  }
  const auth = await pending;
  scope.providers.injectProvider({
    provide: LoopbackTokenAuth,
    value: auth,
    metadata: {
      name: 'LoopbackTokenAuth',
      scope: ProviderScope.GLOBAL,
      description: 'People sign-in for @HttpRoute pages',
    },
  });
  return auth;
}

/** Whether people auth keeps its sessions in the server's `sqlite`, for the warning about a `sqlite` nothing uses. */
export function peopleKeepSessionsInSqlite(scope: Scope, sqlite: SqliteAdapterOptions | undefined): boolean {
  const option = scope.metadata.http?.auth?.people;
  if (option === undefined || scope.persistentQuestions?.cloudflareStorage) return false;
  const store = typeof option === 'object' ? option.store : undefined;
  return peopleStoreBackend({ store }, { redis: scope.metadata.redis, sqlite }) === 'sqlite';
}

/** The routes of the scope's webhook workflows; what claims their requests loads with the first server that has one. */
async function webhookRoutesOf(scope: Scope): Promise<WorkflowWebhookRoute[]> {
  const workflows = webhookWorkflows(scope.workflows?.getWorkflows(true) ?? []);
  if (workflows.length === 0) return [];
  const { signedRequestClaimsOf } = await import('../signed-request/signed-request.claims.js');
  return workflowWebhookRoutes(workflows, signedRequestClaimsOf(scope));
}

function withoutTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * Give a scope the routes it serves: its apps' `@HttpRoute`s, plus the people sign-in routes when `http.auth.people`
 * is set (and the question inbox when `elicitation.persistent` is on too); none when it has neither. The scopes of one `server` share one people auth. Fails fast on a bad or duplicate path, a path of the MCP endpoint, a class that is
 * not an `@HttpRoute`, and a people route without people auth. People sessions are kept in the server's store, when it
 * has one (`sqlite` is the server's, with its path resolved).
 */
export async function attachHttpRoutes(
  scope: Scope,
  server: object,
  stores: { sqlite?: SqliteAdapterOptions } = {},
): Promise<void> {
  const declared = scope.apps.getApps().flatMap((app) => {
    const routes = (app.metadata as { routes?: readonly unknown[] }).routes ?? [];
    return routes.map((target) => ({ target, providers: app.providers, app }));
  });
  const webhooks = await webhookRoutesOf(scope);
  const peopleOption = scope.metadata.http?.auth?.people;
  const questions = scope.persistentQuestions;
  if (questions && peopleOption === undefined) {
    scope.logger.warn(
      'elicitation.persistent is on but http.auth.people is not set, so the question inbox is off: ' +
        "set http: { auth: { people: 'loopback-token' } } to answer questions at /_frontmcp/inbox or with frontmcp inbox",
    );
  }
  if (declared.length === 0 && webhooks.length === 0 && peopleOption === undefined) return;

  const people =
    peopleOption === undefined ? undefined : await peopleAuthFor(scope, server, peopleOption, stores.sqlite);
  // The sign-in routes load with the first server that has routes or people auth (#948)
  const { PEOPLE_SIGN_IN_ROUTES, peopleLogoutRoute } = await import('./people-sign-in.routes.js');
  const builtInRoutes = [
    ...PEOPLE_SIGN_IN_ROUTES,
    ...(people ? [peopleLogoutRoute(people.options.cookiePath ?? '/')] : []),
    ...(questions ? questionInboxRoutes(questions.store, { tellsOfChanges: !questions.cloudflareStorage }) : []),
  ];
  const builtIn = people ? builtInRoutes.map((target) => ({ target, providers: scope.providers })) : [];
  const reserved = computeReservedPaths(scope.entryPath, scope.routeBase, servedHealthPaths(scope.metadata.health));
  const mcpPath = scope.fullPath || '/';
  const served = new Set<string>();

  const toEntry = ({
    target,
    providers,
    app,
  }: {
    target: unknown;
    providers: ProviderRegistryInterface;
    app?: AppEntry;
  }): HttpRouteEntry => {
    const metadata = httpRouteMetadataOf(target);
    if (!metadata) {
      throw new InvalidHttpRouteError('?', String((target as { name?: string }).name), 'not an @HttpRoute class');
    }
    refuseClassHooks('HttpRoute', target as Function);
    const { method } = metadata;
    const path = typeof metadata.path === 'function' ? metadata.path() : metadata.path;
    if (!isHttpRoutePath(path)) throw new InvalidHttpRouteError(method, String(path), HTTP_ROUTE_PATH_MESSAGE);
    const auth = metadata.auth ?? (people ? 'people' : 'public');
    if (auth !== 'public' && auth !== 'bearer' && !people) {
      throw new InvalidHttpRouteError(
        method,
        path,
        "it needs a signed-in person, but http.auth.people is not set: set it, or give the route auth: 'public'",
      );
    }
    const sharesMcpPath = method === 'GET' && withoutTrailingSlash(path) === mcpPath;
    if (!sharesMcpPath) assertNotReserved(method, path, reserved);
    if (sharesMcpPath && metadata.sse) {
      throw new InvalidHttpRouteError(
        method,
        path,
        'an SSE route cannot be on the MCP path: an EventSource asks for text/event-stream, which the MCP endpoint serves there',
      );
    }
    const key = `${method} ${withoutTrailingSlash(path)}`;
    if (served.has(key)) {
      throw new InvalidHttpRouteError(method, path, 'another route already serves this method and path');
    }
    served.add(key);
    const allowAnonymous = auth === 'bearer' && metadata.allowAnonymous === true;
    if (auth === 'bearer') checkBearerRoute(scope, `${method} ${path}`, metadata.authorities, allowAnonymous);
    return {
      method,
      path,
      auth,
      authorities: metadata.authorities,
      allowAnonymous,
      sse: metadata.sse,
      target: target as HttpRouteEntry['target'],
      providers,
      app,
      sharesMcpPath,
    };
  };
  const routes = [...builtIn, ...declared].map(toEntry);
  for (const webhook of webhooks) {
    assertWebhookPathFree(webhook, routes, scope.metadata.http?.routes ?? [], { reserved, mcpPath });
    routes.push(toEntry({ target: webhook.target, providers: scope.providers }));
  }
  const table = new HttpRouteTable(routes, people);
  scope.httpRouteTable = table;
  scope.onDispose(() => table.closeStreams());
}

/** Refuse a bearer route with authorities nothing enforces; warn when it serves anonymous callers or public mode. */
function checkBearerRoute(
  scope: Scope,
  route: string,
  authorities: AuthoritiesMetadata | undefined,
  allowAnonymous: boolean,
): void {
  if (authorities !== undefined) {
    // The path's own parameters are always there; the route says nothing about the fields of a body
    const mayOmit = (argument: string) => !route.split('/').includes(`:${argument}`);
    assertEntryAuthorities(
      scope.authoritiesEngine,
      scope.authoritiesContextBuilder,
      [{ label: `HTTP route "${route}"`, authorities, mayOmit }],
      scope.logger,
    );
  }
  const authOptions = scope.auth?.options;
  const publicMode = !authOptions || isPublicMode(authOptions);
  if (allowAnonymous && (!authOptions || allowsPublicAccess(authOptions))) {
    scope.logger.warn(
      `HTTP route ${route} has allowAnonymous: true, so it serves the callers the server's auth admits without ` +
        'signing in, and publicAccess does not limit them there.',
    );
  } else if (publicMode) {
    scope.logger.warn(
      `HTTP route ${route} has auth: 'bearer', but the server's auth is in public mode, so a caller without a token ` +
        'this server issued is anonymous and gets 401: set auth to the mode that verifies your tokens, or give the ' +
        "route auth: 'public'.",
    );
  }
}

/**
 * Refuse a workflow's webhook on a path another route answers for its method (an `@HttpRoute`, another webhook or an
 * `http.routes` entry, `:name` parameters included), on the MCP endpoint's path, or on a reserved FrontMCP path.
 */
function assertWebhookPathFree(
  webhook: WorkflowWebhookRoute,
  routes: readonly HttpRouteEntry[],
  customRoutes: readonly { method: string; path: string }[],
  paths: { reserved: ReturnType<typeof computeReservedPaths>; mcpPath: string },
): void {
  const { method, path, workflow } = webhook;
  const refuse = (reason: string) =>
    new InvalidHttpRouteError(method, path, `the webhook of workflow "${workflow}" ${reason}`);
  if (withoutTrailingSlash(path) === paths.mcpPath) throw refuse("is on the MCP endpoint's path");
  assertNotReserved(method, path, paths.reserved);
  const other = [...routes, ...customRoutes].find(
    (route) => route.method.toUpperCase() === method && matchRoutePath(route.path, path) !== undefined,
  );
  if (other) throw refuse(`collides with the route ${other.method} ${other.path}`);
}
