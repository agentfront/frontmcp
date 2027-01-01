---
name: create-http-route
description: Serve pages, APIs and live SSE views beside the MCP endpoint with @HttpRoute classes that share the app's providers, behind people auth or the server's bearer auth and authorities, and a same-origin check
---

# HTTP Routes: Pages and APIs for People

An `@HttpRoute` class serves an HTTP request beside the MCP endpoint, on the same port. It gets the providers of its app
(`this.get()`), the same instances the app's tools get, so an agent and a person look at one state. Every route runs
through the hookable `http:route` flow, on the Node server and on `createFetchHandler()` alike: the IP filter, the
global rate limit, a same-origin check on mutations, people or bearer auth, the route's `authorities`, then
`handle()`.

## When to Use This Skill

### Must Use

- A web page, a JSON API or a live view for a person, next to the tools an agent calls
- A page that shows what the agent changed (a board, a queue, a report) while it changes
- Signing a person in to such pages on a local server, without an identity provider
- A JSON API for the clients that call your tools, with the same token and the same `authorities` policy

### Recommended

- Replacing a separate dashboard process that rebuilds the state the MCP server already holds
- Replacing a plain `http.routes` handler that needs DI, auth or SSE

### Skip When

- The caller is an MCP client: write a tool or a resource (`create-tool`, `create-resource`)
- A raw handler is enough (a webhook, a file download): `http.routes` in `frontmcp-config` (`configure-http`)
- A signed webhook only starts a workflow: give the workflow `trigger: 'webhook'` (`create-workflow`)
- The server runs only over stdio or `createDirect()`: routes need an HTTP adapter (a shared local server, `runShared()`, has one: see `shared-local-server` in `frontmcp-deployment`)

> **Decision:** Use `@HttpRoute` when a person, through a browser or a script, reads or changes what your tools work on.

## Steps

### Step 1: Write the route

```typescript
import { httpRespond, HttpRoute, HttpRouteContext } from '@frontmcp/sdk';

import { BoardService } from './board.service';

@HttpRoute({ method: 'GET', path: '/board/:id' })
export class BoardPage extends HttpRouteContext {
  async handle() {
    return this.get(BoardService).find(this.params['id']); // an object answers JSON
  }
}

@HttpRoute({ method: 'POST', path: '/board/:id/cards' })
export class AddCardRoute extends HttpRouteContext {
  async handle() {
    const { title } = this.request.body as { title: string };
    await this.get(BoardService).add(this.params['id'], title);
    return undefined; // 204
  }
}

@HttpRoute({ method: 'GET', path: '/', auth: 'public' })
export class HomePage extends HttpRouteContext {
  handle() {
    return httpRespond.html('<h1>Board</h1>');
  }
}
```

`this.request` holds the method, path, headers, query and parsed body (with `bodyBytes`, its bytes as received, for a
digest or a signature over the exact body); `this.params` the path parameters;
`this.person` the signed-in person on a `'people'` or `'subject'` route; `this.auth` the verified caller on a
`'bearer'` route (Step 3b). `this.get()`, `this.tryGet()`, `this.scope`,
`this.fetch()` and `this.context` work as in a tool.

What `handle()` returns becomes the response:

| Return value                                         | Response                                      |
| ---------------------------------------------------- | --------------------------------------------- |
| An output from `httpRespond` (`html`, `redirect`, …) | As it is, status and headers included         |
| An `httpRespond` output that is not valid            | `500`, and the error is logged                |
| An object or an array                                | `200` JSON                                    |
| A string                                             | `200` `text/plain`                            |
| Nothing                                              | `204`                                         |
| A thrown `PublicMcpError`                            | Its status, `{ "error": "<its message>" }`    |
| Any other throw                                      | `500 Internal Server Error`, message not sent |

A `fetch` route reads the path of `request.url`, which is the path the route was matched on. A request whose path is another
one in a URL, because it has a `.` or `..` segment (also as `%2e`) or a `\`, is answered `400` on the Node hosts before
the route runs. Browsers and `fetch()` send no such path, and `createFetchHandler()` gets the URL without one.

`httpRespond.redirect(location)` answers `302` with that `Location`: an absolute URL, or a reference relative to the
request such as `/board`. Characters a URL does not carry are sent percent-encoded as UTF-8, as Express encodes
them: those outside ASCII, `"`, `<`, `>`, `` ` ``, `{`, `}`, and a `%` that starts no `%XX` escape. So `/board/東京` is
sent as `/board/%E6%9D%B1%E4%BA%AC`, and the rest of the location as given. A location with whitespace or a control
character is not valid. A browser takes `//other.example` or `/\other.example` to another site, so check a location
that comes from the request against your own list of paths before redirecting to it.

An object whose `kind` is an `httpRespond` kind (`redirect`, `json`, `text`, `html`, `empty`, …) and that is valid
for that kind is a response, with the kind's defaults: `{ kind: 'redirect', location: '/board' }` is a `302`. One that
is not valid and has a `status`, as every `httpRespond` output has, such as `{ ...httpRespond.json(body), status: 301 }`,
fails the request with `500` and logs an `InvalidHttpRouteResponseError` naming the route and the problem; it is never
sent to the client as data. Any other object, such as `{ kind: 'text', text: 'hello' }`, is sent as JSON.

### Step 2: List it in the app

```typescript
@App({
  name: 'board',
  providers: [BoardService],
  tools: [AddCardTool],
  routes: [BoardEvents, BoardPage, AddCardRoute, HomePage],
})
class BoardApp {}
```

The first route whose method and path match a request answers it, in the order `routes` lists them, so list a
literal path (`/board/events`, Step 4) before a parameter route it would also match (`/board/:id`). A route belongs to
its app's scope: a `standalone` or `splitByApp` app's routes get that app's providers. Paths are
absolute (not under the app's MCP path), and both adapters serve a route wherever its path is.

### Step 3: Turn on people auth

```typescript
@FrontMcp({
  info: { name: 'board', version: '1.0.0' },
  apps: [BoardApp],
  http: { port: 3000, auth: { people: 'loopback-token' } },
})
export default class Server {}
```

With `http.auth.people` set, a route needs a signed-in person unless its `auth` is `'public'`. Without it, routes are
public, and a route that says `auth: 'people'` or `'subject'` fails startup with `InvalidHttpRouteError`.

`auth: 'subject'` is for a page that shows one MCP caller's data, such as the persistent-question inbox: it takes only
a person signed in with a code made by `createCode({ subject })`, and `this.person.subject` names the caller. Each kind
of sign-in opens only its own routes: a subject's session gets `401` on a `'people'` route, and a session from the
startup token gets `401` on a `'subject'` route, so a code sent to one person for their questions opens nothing else.

### Step 3b (optional): Require the server's bearer auth, and check authorities

```typescript
@HttpRoute({ method: 'GET', path: '/api/projects/:projectId', auth: 'bearer', authorities: 'projectMember' })
export class ProjectApi extends HttpRouteContext {
  async handle() {
    return this.get(Projects).find(this.params['projectId'], this.auth.user.sub);
  }
}
```

`auth: 'bearer'` admits the signed-in callers the MCP endpoint's `auth` admits, with the same `session:verify` check:
a token the server doesn't accept (or none) gets the endpoint's `401` and `WWW-Authenticate` challenge, one without a
`requiredScopes` scope its `403`. It needs no `http.auth.people`. `this.auth` is the verified caller, as in a tool
(roles, permissions and claims through `authorities.claimsMapping`, and `authorities.pipes`).

A caller the server's auth admits without signing in (transparent `allowAnonymous`, local or remote
`allowDefaultPublic` and its anonymous tokens, public mode) also gets `401`: `publicAccess` limits what such a caller
may do on the MCP endpoint, and a route has no `publicAccess` entry. Set `allowAnonymous: true` on a route that serves
them too: `this.auth.isAnonymous` is then `true` and `this.auth.user.sub` an `anon:` subject, and the server warns at
startup that the route serves them. In `public` mode, where only a token the server issued names a caller, a bearer
route without `allowAnonymous` warns at startup. Up to 1.13.2 a bearer route served those callers as anonymous.

A token is held to what it was granted on its routes as on its tools. A route of an app the token's `authorized_apps`
leave out (`incrementalAuth`) gets `403`, as the app's tools answer `AuthorizationRequiredError`; so does a route of
an app none of whose tools the person selected on the consent screen (`consent.selectedTools`). A `throttle.global`
limit counts every request to a bearer route, one partitioned by `'userId'`, `'session'` or a function under the
verified caller, checked after the token; a function-partitioned one also counts a request the token check refuses,
without a caller.

`authorities` is a tool's `authorities` (a profile name, a list of names, or a policy), checked after the token and
before `handle()`. Its `input` is the request body's fields and the path's parameters, which win, so
`{ fromInput: 'projectId' }` reads `/api/projects/:projectId`, and one profile covers a route and the tool that takes
`projectId`. A denied caller gets `403` `{ "error": "Forbidden" }` (the reason is logged at verbose). `authorities`
needs `auth: 'bearer'` (`InvalidDecoratorMetadataError` otherwise), and a server without `@FrontMcp({ authorities })`,
or a rule that names an unknown profile, fails startup with `AuthConfigurationError`. On an SSE route the stream ends
when the token expires. Up to 1.13.1 a route could take only `'people'`, `'subject'` or `'public'`, and only an
`http.routes` entry could require the token.

### Step 4 (optional): Serve a live view over SSE

```typescript
import { HttpRoute, HttpRouteContext, resourceStore } from '@frontmcp/sdk';

export const boardStore = resourceStore();
export const board = boardStore.key<string[]>('board', { initial: [] });

@HttpRoute({ method: 'GET', path: '/board/events', sse: { store: boardStore, topics: [board.name] } })
export class BoardEvents extends HttpRouteContext {
  async handle() {
    return (await board.get()).value; // the view: sent at once, then after each burst of writes
  }
}
```

A write to the key (`board.update(...)` in a tool, or in another process that shares the store) publishes its topic;
the route calls `handle()` again and sends the result as a `data:` event (an object as JSON, a string line by line).
Publishes within `coalesceMs` send one view. A reader that falls behind gets the latest view, not a backlog, so make
each view the whole current state. `undefined` sends nothing. A `: keep-alive` comment goes out after `heartbeatMs`
without a view. The stream ends, and stops listening to the store, when the client disconnects or the server shuts
down, and on a people route when the person's session expires or ends (checked before each view and heartbeat). See
`create-resource` (`materialized-resource`) for the store.

Each view, the first one too, is made in a request of its reader, whoever wrote: `this.auth`, `this.person`,
`this.params` and `this.context` are those of the request that opened the stream, and a tool the view calls with
`this.callTool()` runs for that caller, with its session, headers and trace, a request id of its own, and new
request-scoped providers for each view. The route itself is one object for the whole stream, and so is what it gets with
`this.get()`: a request-scoped provider it holds keeps its state from view to view. The tool does not see what a hook or the route stored on the context of the
request that opened the stream (`this.context.set()`): pass it as an argument, or store it in a hook of
`tools:call-tool`. No client waits for the request of a view, so the tool cannot elicit and its progress goes nowhere.
On a `'public'` route the server verifies the reader's token once, when a view first calls what only an admitted caller
may (listing tools or skills, for example), and again only after the token expired.
`sse.store.subscribe()` is called outside every request: a store of your own does not see the reader there, only the
platform bindings (a Worker's `env`), as `new FrontMcpContextStorage().getStore()?.platformEnv`.

## `@HttpRoute` Options

| Field             | Type                                              | Default                                             | Notes                                                                                                                                                                             |
| ----------------- | ------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method`          | `'GET' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE'` | Required                                            |                                                                                                                                                                                   |
| `path`            | `string` or `() => string`                        | Required                                            | Literal segments and `:name` parameters (`/board/:id`); Express wildcards and groups (`*`, `()`, `{}`) are refused. A function is called once at startup, for a path from options |
| `auth`            | `'people' \| 'subject' \| 'bearer' \| 'public'`   | `'people'` with `http.auth.people`, else `'public'` | `'bearer'`: the MCP endpoint's auth (Step 3b)                                                                                                                                     |
| `authorities`     | a profile name, a list of names or a policy       | None                                                | With `auth: 'bearer'` only; input is the body's fields and the path's parameters                                                                                                  |
| `allowAnonymous`  | `boolean`                                         | `false`                                             | With `auth: 'bearer'` only; also serve the anonymous callers the server's auth admits                                                                                             |
| `sse.store`       | anything with `subscribe(topic, listener)`        | Required with `sse`                                 | A `resourceStore()`; a key's topic is its name                                                                                                                                    |
| `sse.topics`      | `string[]`                                        | Required with `sse`, at least one                   |                                                                                                                                                                                   |
| `sse.coalesceMs`  | `number`                                          | `50`                                                |                                                                                                                                                                                   |
| `sse.heartbeatMs` | `number`                                          | `15000`                                             |                                                                                                                                                                                   |

An SSE route must be `GET`. An invalid option throws `InvalidDecoratorMetadataError` when the class is decorated, for
example `@HttpRoute invalid metadata for "path": path must start with "/" and hold no query, fragment or whitespace`.

### Paths the MCP endpoint keeps

A route on the paths of the MCP endpoint fails startup with `ReservedRouteCollisionError`: `<mcp>/sse`,
`<mcp>/message`, `<mcp>/server-card`, `/oauth/*`, `/.well-known/*`, `/health`, `/metrics` and the health probes, and
any method but `GET` on the MCP path itself. A `GET` route on the MCP path (`/` by default) serves page loads there: a
`GET` that asks for `text/event-stream` or carries `Mcp-Session-Id` still reaches the MCP endpoint, so an SSE route
there, which an `EventSource` could never reach, fails startup with `InvalidHttpRouteError`. Two routes of one scope on
one method and path fail startup with `InvalidHttpRouteError`; when routes of two scopes (`splitByApp`, a standalone
app) serve one path, the first scope's serves it on every adapter.

## People Auth (`'loopback-token'`)

1. **At startup** the server prints, once, to stderr: `[frontmcp] people sign-in token: <token>`, while stderr is a
   terminal. Where stderr goes to a log, a container's output without a terminal or the pipe of the MCP client that
   started the server, the token is not printed (since 1.14; up to 1.13 it was printed whatever stderr was), since
   that reader would hold it: the server logs `The people sign-in token is not printed, since stderr is not a terminal`
   instead, and tools make the codes (step 2). The check is whether stderr is a terminal, so a container given one
   (`docker run -t`) prints the token, and its logs keep it: set `startupToken: 'off'` wherever the output is kept.
   `startupToken: 'stderr'` prints it anyway, `'off'` never. An edge runtime, whose stderr is a log, never prints it.
   Nothing logs it again, and nothing can read it back.
2. **A one-time code.** A CLI or another local process trades the token for a code:
   `POST /_frontmcp/people/code` with `Authorization: Bearer <token>` answers
   `{ "code", "expiresAt", "loginPath": "/_frontmcp/people/login?code=…" }`. A tool in the server needs no token:
   `this.get(LoopbackTokenAuth).createCode()`. `createCode({ subject })` signs the person in for that MCP subject, on
   `auth: 'subject'` routes only: `this.person.subject` there, which is how the persistent-question inbox shows a
   person only their own caller's questions (`printQuestionInboxLink(this)` prints such a link for the calling user on
   the server's console). Any code is a credential: send it to the person, never back to the MCP client (a tool
   result, which the agent reads and could sign in with), and never to a log. Tool code can make one for any subject,
   so the binding is as strong as the tools that call `createCode`. A `subject` must be a non-empty string:
   `createCode({ subject: '' })` or `createCode({ subject: undefined })` throws a `TypeError` (from 1.14), so a caller
   whose subject is missing never gets a code for every people route; leave `subject` out for that kind.
3. **The sign-in page.** The person opens `/_frontmcp/people/login?code=<code>&next=/board`. The page signs nothing in:
   its form posts the code back from the server's own origin. It is served with `Referrer-Policy: same-origin`, so the
   POST carries the page's `Origin` (up to 1.13.1 it was `no-referrer`, whose form posts send `Origin: null` and were
   refused).
4. **The cookie.** `POST /_frontmcp/people/login` (a form, or JSON `{ "code", "next" }`) spends the code and sets
   `frontmcp_people=<session>; Path=/; Max-Age=<s>; HttpOnly; SameSite=Strict`, then goes to `next` (a path on this
   server; anything else goes to `/`). The cookie is `Secure` when the sign-in reaches the server over https, or is
   posted from an https page (its `Origin`), as behind a proxy that ends TLS (from 1.14; before, that needed
   `FRONTMCP_PUBLIC_URL` or `FRONTMCP_TRUST_PROXY`), and on every sign-in with `cookieSecure: true`.
5. **Signing out.** `POST /_frontmcp/people/logout` (from 1.14) ends the session of the request's cookie, on every
   process that shares the store, and clears the cookie; a request without a session gets the same answer. It goes
   through the same-origin check, so a page of another site cannot sign a person out. A form field `next` names where
   its link goes. With a `cookiePath`, it is served under that path, where the browser sends the cookie:
   `/board/_frontmcp/people/logout` for `cookiePath: '/board'`. Give your pages a sign-out button:
   `<form method="post" action="/_frontmcp/people/logout"><button>Sign out</button></form>` with the default
   `cookiePath`, and `<form method="post" action="/board/_frontmcp/people/logout"><button>Sign out</button></form>`
   with `cookiePath: '/board'`.

| `http.auth.people` field | Default            | Notes                                                                                                   |
| ------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------- |
| `mode`                   | `'loopback-token'` | The string `'loopback-token'` is the same with every default                                            |
| `codeTtlMs`              | `60000`            | At most `600000`                                                                                        |
| `sessionTtlMs`           | `43200000` (12 h)  |                                                                                                         |
| `maxFailedAttempts`      | `5`                | Bad tokens or codes from one client before it is locked out                                             |
| `lockoutMs`              | `60000`            | How long a lockout lasts, and how long a bad attempt counts                                             |
| `cookiePath`             | `'/'`              | The cookie's `Path`; set it to the common prefix of your people routes                                  |
| `cookieSecure`           | `false`            | `true` marks the cookie `Secure` on every sign-in, over http too                                        |
| `store`                  | the server's store | `false` keeps sessions in memory although the server has a store                                        |
| `startupToken`           | `'terminal'`       | `'stderr'` prints the token although stderr is no terminal, but never on an edge runtime; `'off'` never |

An invalid value fails startup with `InvalidPeopleAuthOptionsError` (`http.auth.people: <problem>`).

- A code works once and expires after `codeTtlMs`; the cookie value is a fresh random value, never the token or a code.
- The token, codes and sessions are kept as SHA-256 digests and compared in constant time.
- Sessions are kept in the server's store when it has one (its `redis`, else its `sqlite`, else a Redis or SQLite
  `auth.tokenStorage`), so a restart or an upgrade signs no one out (from 1.13.2). Only the digest of the cookie value
  is kept, with its expiry and subject, under `<redis.keyPrefix>people:<info.name>:` on the server's `redis` (`mcp:` by
  default) and `mcp:people:<info.name>:` on the other stores, so two servers sharing a store never share a sign-in,
  whether their names or their `keyPrefix`es tell them apart (up to 1.13 the Redis key ignored `keyPrefix`, so a
  server with a `keyPrefix` of its own signs its people out once on the upgrade to 1.14). Without a store, or with `store: false`, sessions live in memory and a restart signs everyone out; startup
  warns about that unless `store: false` is set. A store that cannot be opened is logged and leaves sessions in memory.
- `POST /_frontmcp/people/logout`, or `this.get(LoopbackTokenAuth).endSession(cookieValue)` in a route of your own,
  signs a person out. With a store, each people request and each
  SSE check reads the store, so a sign-out on one process ends the session on every process that shares the store,
  from its next request (from 1.13.2). The limits, all while the store fails: a process that cannot read the store
  keeps the sessions it made itself signed in, and refuses the others; a session the store could not keep lives only
  in the process that made it, so only that process can sign it out; and when the store cannot remove a signed-out
  session, the process that signed it out refuses it at once and tries the removal again (when the cookie comes back,
  at the next sign-in, and at shutdown), but other processes, and that process after a restart, accept it until the
  removal succeeds or the session expires.
- The token and the codes always live in memory: a restart makes a new token, and an unspent code stops working. All
  the scopes of one server share one token and one set of sessions.
- Cookies are not isolated by port: another server on `localhost` receives `frontmcp_people`, and two FrontMCP servers
  on `localhost` sign each other out unless their `cookiePath`s differ.
- The lockout is keyed by the client's address (`X-Forwarded-For` only behind `FRONTMCP_TRUST_PROXY`), so clients that
  share one address share a lockout. It only answers wrong tokens and codes with `429`: the right token and a valid
  code are always taken, and clear the client's failures (from 1.14; up to 1.13 a locked-out address was refused those
  too).

| Refusal                                     | Status | Code                   |
| ------------------------------------------- | ------ | ---------------------- |
| A people route without a valid session      | `401`  | `PERSON_NOT_SIGNED_IN` |
| A wrong token, or a wrong, used or old code | `401`  | `SIGN_IN_REFUSED`      |
| Too many wrong ones from one client         | `429`  | `SIGN_IN_LOCKED`       |

## The Same-Origin Check

A `POST`, `PUT`, `PATCH` or `DELETE` from another site is refused with `403`
(`{ "error": "Cross-origin requests may not change anything here." }`, `CROSS_ORIGIN_REQUEST`), the sign-in post
included, which makes signing in CSRF-safe. The rules are the loopback Origin rules of the MCP endpoint:

- an `Origin` the server lists in `http.cors.origin` (a string or an array) or
  `http.security.dnsRebindingProtection.allowedOrigins` is accepted, and so is another loopback spelling of the same
  port (`localhost`, `127.0.0.1`, `[::1]`) that the server answers under: all three while it holds both loopback
  addresses of its port (see Network Binding in `configure-http`). `cors.origin: true` or `'*'` lists none;
- an `Origin` whose host is the request's `Host` (or `X-Forwarded-Host` when `FRONTMCP_TRUST_PROXY` is set) is accepted
  unless `Sec-Fetch-Site` says something other than `same-origin` or `none`; any other `Origin`, `null` included, is
  refused;
- without an `Origin`, a `Sec-Fetch-Site` other than `same-origin` or `none` is refused;
- a request with neither header (a CLI, an agent) is allowed.

A page of yours that posts a `<form>` must not be served with `Referrer-Policy: no-referrer`, as a header or a
`<meta name="referrer">`: the browser then sends `Origin: null`, which this check and the DNS-rebinding `Origin` check
refuse. For a form that posts to the page's own origin, use `same-origin`, which still sends no referrer to other
sites. A form that posts to another origin you list in `allowedOrigins` gets `Origin: null` under `same-origin` too:
serve that page with `strict-origin-when-cross-origin` (the browsers' default), which sends the page's origin unless the
post goes from `https` to `http`. A `fetch()` POST sends the page's origin under both.

The check compares the `Origin` with the request's own `Host`, which a page on a DNS-rebound name sets to that name.
Host validation (`http.security.dnsRebindingProtection`) is what refuses such a host: it is on by default on a loopback
Node server, and for a loopback caller of `createFetchHandler()`. Name the hosts of any other server in `allowedHosts` or
`FRONTMCP_ALLOWED_HOSTS`. The session cookie is host-only, so a rebound page never carries it to a people route.

## Hooks

Each stage of `http:route` is hookable: `checkIpFilter`, `findRoute`, `acquireQuota`, `checkSameOrigin`,
`authenticatePerson`, `authenticateBearer`, `checkAuthorities`, `handle`.

```typescript
import { HttpRouteHook, Plugin } from '@frontmcp/sdk';

@Plugin({ name: 'route-audit' })
export class RouteAuditPlugin {
  @HttpRouteHook.Will('handle')
  async audit(): Promise<void> {
    // runs before every route's handle(), after auth
  }
}
```

Each `handle()` (and each view an SSE route sends) is a work span named by the route's method and declared path, so
with `observability.stalls` on, a stall while it runs names it: `while running http GET /board/:id (604 ms)`. See
`frontmcp-observability` → `stall-detection`.

## `@HttpRoute` or `http.routes`

|                   | `@HttpRoute`                                 | `http.routes`                          |
| ----------------- | -------------------------------------------- | -------------------------------------- |
| Declared in       | `@App({ routes })`                           | `@FrontMcp({ http: { routes } })`      |
| Handler           | A class with `handle()`, the app's providers | `(req, res, next)`, no DI              |
| Runs through      | The `http:route` flow (hookable)             | The `http:ip-filter` flow              |
| Auth              | People auth, or `auth: 'bearer'`             | `auth: true`: the MCP `session:verify` |
| Authorities       | `authorities`, with `auth: 'bearer'`         | None                                   |
| Same-origin check | On mutations                                 | None                                   |
| SSE from a store  | `sse: { store, topics }`                     | Write it yourself                      |
| Named in a stall  | Yes, as `http GET /path/:param`              | No                                     |

## Common Patterns

| Pattern                 | Correct                                              | Incorrect                                       | Why                                                             |
| ----------------------- | ---------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| State shared with tools | A provider in the app's `providers`, `this.get()`    | A module-level variable                         | Providers are per server, and testable                          |
| A sign-in link          | `this.get(LoopbackTokenAuth).createCode()` in a tool | Put the token in a URL                          | A code works once and expires; the token is for local processes |
| Changing state          | `POST` / `PUT` / `PATCH` / `DELETE`                  | A `GET` that writes                             | Only mutations get the same-origin check                        |
| Live views              | `sse` with whole-state views                         | Deltas in each event                            | A slow reader gets only the latest view                         |
| Open pages              | The page's `auth` set to `'public'`                  | Leave `http.auth.people` off for the whole host | Every other route keeps people auth                             |

## Verification Checklist

- [ ] Each route class extends `HttpRouteContext`, has `handle()`, and is in `@App({ routes })`
- [ ] Routes that change state use `POST`, `PUT`, `PATCH` or `DELETE`
- [ ] With `http.auth.people`, a page without a cookie answers `401`, and the printed token signs a browser in
- [ ] A `POST` with `Origin: https://evil.example` answers `403`
- [ ] An SSE route sends a new view after a write to its store

## Troubleshooting

| Problem                                      | Cause                                        | Solution                                                                                                                                                                    |
| -------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` with a cookie that just worked         | The server restarted: sessions are in memory | Sign in again with a new code                                                                                                                                               |
| `403 Cross-origin requests may not change …` | The page posting is on another origin        | Serve it from the server, or list its origin in `http.cors.origin`                                                                                                          |
| `429` from the sign-in route                 | Too many bad codes from this client          | Wait `lockoutMs`, then use a fresh code                                                                                                                                     |
| `ReservedRouteCollisionError` at startup     | The path is one the MCP endpoint serves      | Move the route                                                                                                                                                              |
| `403 Forbidden` on a bearer route            | The route's `authorities` denied the caller  | Check the token's claims and `claimsMapping`; the reason logs at verbose                                                                                                    |
| `401` on a bearer route without a token      | The caller is anonymous                      | Send a token; or, when the server's auth also admits callers without one, set `allowAnonymous: true` on the route (the route alone admits nobody the server's auth refuses) |
| SSE events stop behind a proxy               | The proxy buffers or times out idle streams  | Lower `sse.heartbeatMs`; the route already sends `X-Accel-Buffering: no`                                                                                                    |

## Reference

- [HTTP routes](https://frontmcp.dev/reference/sdk/http-route)
- Related skills: `create-resource`, `create-provider`, `create-plugin-hooks`, `official-plugins`, `configure-http`
