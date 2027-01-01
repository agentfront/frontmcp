---
name: distributed-ha
description: Deploy FrontMCP across multiple pods with heartbeat, cross-pod request relay, session takeover, and notification relay for zero-downtime failover
---

# Distributed High Availability

FrontMCP's HA module lets any pod receive any request of an MCP session, using Redis. Four components work together: HeartbeatService (liveness detection), request relay (a request for a session another live pod owns is served by that pod), session takeover (atomic CAS — a session whose owner stopped is served by the receiving pod), and NotificationRelay (cross-pod MCP notifications).

## When to Use This Skill

### Must Use

- Running 2+ FrontMCP pods behind a load balancer with Redis available
- Production deployments where pod restarts must not drop active MCP sessions
- Kubernetes deployments with rolling updates or horizontal pod autoscaling

### Recommended

- Any production deployment where zero-downtime upgrades are needed
- Multi-region setups with Redis replication

### Skip When

- Single-pod deployments (use `deploy-to-node` instead)
- Serverless platforms (Vercel, Lambda, Cloudflare) --- stateless by design
- Development and testing --- use `direct-client` or standalone mode

> **Decision:** Use this skill when you need session continuity across pod restarts. Skip for serverless or single-pod setups.

## Prerequisites

- A store every pod shares when the server takes signed webhooks, DPoP proofs or uploads: the top-level `redis` is one. Without it the server does not start (since 2.0), unless `idempotency: { allowPerInstanceReplay: true }` accepts one use per pod
- Redis 6+ accessible from all pods: a single node, or a Redis Cluster (AWS ElastiCache with cluster mode on) with `cluster: true` beside `host`/`port` (see `setup-redis`)
- `@frontmcp/sdk` and `@frontmcp/cli` installed
- `FRONTMCP_DEPLOYMENT_MODE=distributed` environment variable
- The same `MCP_SESSION_SECRET` on every pod (session ids are encrypted with it; a pod with another secret answers other pods' sessions with `404`). A distributed deployment needs it outside production too: without it, a server that keeps sessions refuses to start (`SESSION_SECRET_REQUIRED`), or, with `transport.defaultProtocolVersion: '2026-07-28'`, answers older clients' `initialize` with that error

## Step 1: Configure @FrontMcp Decorator

```typescript
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { provider: 'redis', host: 'redis', port: 6379 },
  transport: {
    persistence: {
      redis: { provider: 'redis', host: 'redis', port: 6379 },
    },
  },
})
class Server {}
```

## Step 2: Create Configuration File

```typescript
// frontmcp.config.ts
import { defineConfig } from '@frontmcp/cli';

export default defineConfig({
  name: 'my-server',
  version: '1.0.0',
  deployments: [
    {
      target: 'distributed',
      ha: {
        heartbeatIntervalMs: 10000,
        heartbeatTtlMs: 30000,
        takeoverGracePeriodMs: 5000,
      },
    },
  ],
});
```

## Step 3: Build and Deploy

```bash
export FRONTMCP_DEPLOYMENT_MODE=distributed
export MCP_SESSION_SECRET='<same value on every pod>'  # replace with your shared secret
frontmcp build --target distributed
```

The build writes the `ha` block to `FRONTMCP_HA_*` variables in the generated setup file (only when the platform has not set them), and every pod reads them at startup.

Deploy with Docker or Kubernetes (see example below).

## Step 4: Verify Heartbeats

```bash
# Check heartbeat keys exist for each pod
redis-cli --scan --pattern "*:ha:heartbeat:*"

# Inspect a heartbeat value
redis-cli GET "mcp:17c9cb4fad51e66b:ha:heartbeat:mcp-server-7b8f9-abc12"
# Returns: {"nodeId":"mcp-server-7b8f9-abc12","startedAt":1712620800000,"lastBeat":1712620810000,"sessionCount":5}
```

## Configuration

| Field                   | Environment variable                | Type   | Default     | Description                                      |
| ----------------------- | ----------------------------------- | ------ | ----------- | ------------------------------------------------ |
| `heartbeatIntervalMs`   | `FRONTMCP_HA_HEARTBEAT_INTERVAL_MS` | number | 10000       | How often each pod writes its heartbeat to Redis |
| `heartbeatTtlMs`        | `FRONTMCP_HA_HEARTBEAT_TTL_MS`      | number | 30000       | TTL for heartbeat key (should be 2-3x interval)  |
| `takeoverGracePeriodMs` | `FRONTMCP_HA_TAKEOVER_GRACE_MS`     | number | 5000        | Wait time before claiming orphaned sessions      |
| `redisKeyPrefix`        | `FRONTMCP_HA_KEY_PREFIX`            | string | `<keys>ha:` | Redis key prefix for all HA keys                 |

`<keys>` is what the keys of the server's sessions start with (since 2.0): the `keyPrefix` of `transport.persistence.redis` or of the top-level `redis`, or, when it is the default `mcp:`, `mcp:<hash>:` with the first 16 hex digits of the SHA-256 of `server:<info.name>`. The heartbeats, the relay channels (`<keys>ha:`), the bus (`<keys>bus:`) and the stored sessions (`<keys>session:`) go together, so servers with different names do not see each other's instances and sessions on one Redis. Give every pod of a deployment the same `info.name`. Two deployments of one server on the same Redis need a `keyPrefix` each. Servers with different names keep their job runs apart without one (BC2-322); those that run tasks need a `tasks.keyPrefix` each (BC2-285). `mcp:ha:` written out as the `redisKeyPrefix` counts as the default.

`heartbeatTtlMs` is also how long a request for a stopped pod's session is answered with `503` + `Retry-After` before another pod takes it over.

## Architecture

### Heartbeat Service

Each pod writes `<keys>ha:heartbeat:{nodeId}` to Redis every `heartbeatIntervalMs` with PX TTL of `heartbeatTtlMs`. The value contains `{ nodeId, startedAt, lastBeat, sessionCount }`. When a pod dies, the key expires.

### Request Relay

The owner of each session is recorded on the transport bus (`<keys>bus:session:{sessionId}`) and in the persisted session record. The hookable `relayToSessionOwner` stage of `http:request` (after the IP filter, before quota and auth) finds it — only for session ids the deployment minted (they decrypt under `MCP_SESSION_SECRET`), so other ids cost no Redis lookup; when it is another **live** pod the request (method, URL, headers, parsed body, client address) is published to `<keys>ha:notify:{ownerNodeId}`. The owner runs it through its own full `http:request` flow — auth, quota, transport and hooks run there — and streams the response (status, headers, each chunk, end; SSE included, with keepalive frames while it is quiet) back. A client disconnect aborts it on the owner. An owner that does not listen, does not acknowledge within 5s, loses its heartbeat mid-request, or sends nothing for three heartbeat intervals yields `503` + `Retry-After` (`SessionOwnerUnreachableError`), never a 500 (a response already started is ended). A response frame the owner cannot publish aborts the response there and ends it on the relaying pod. A relayed request is never relayed again. The owner's copy of a relayed request behaves as a request whose body has arrived: it ends when read, and its socket has nothing to close. Up to 1.9.2, with `@hono/node-server` 1.19.17 the owner exited about 0.5 s after serving any relayed request (`TypeError: socket.destroySoon is not a function`).

### Session Takeover

When a request arrives for a session owned by a dead pod:

1. The live pod checks if the owner's heartbeat key exists
2. If missing, runs an atomic Lua CAS script: verifies `expectedOldNodeId`, updates `nodeId` + `reassignedAt`
3. On success it recreates the transport from the persisted session (keeping `reassignedAt` / `reassignedFrom`), records itself as owner on the bus, and serves the request; if another pod won the race, it relays the request to that pod

A pod whose heartbeat lapsed (Redis unreachable for `heartbeatTtlMs`) may have lost sessions it still holds. Before serving one again it re-reads the persisted record (once per lapse); if another pod owns it now, it drops its transport, leaves the record to the new owner, and relays the request there. While Redis stays unreachable it keeps serving what it holds.

Takeover needs `transport.persistence` (Streamable HTTP only — an SSE stream cannot move to another pod).

A session its client ended with `DELETE` is removed from `transport.persistence` too, public and anonymous sessions included, so no restart or takeover brings it back (up to 1.9.1 a public session's record stayed). If the store cannot delete the record, the `DELETE` fails rather than answering `204`, so the client can retry; while the instance has not reached its Redis store since it started, it answers `503` with `Retry-After` (since 2.0, BC2-287). Outside distributed mode several instances can hold one session in memory: before serving it from memory, an instance checks that the session's stored record is still there, and drops its transport when it is gone, so a session deleted (or expired) through one instance answers `404` on the others too. If the store can't be read, or doesn't answer within `transport.persistence.sessionCheckTimeoutMs` (default 500 ms; a paused Redis or a partition that doesn't reset TCP), the instance keeps serving the session from memory until a later check succeeds, logging `Could not confirm the session is still stored — serving it here` with `The session store did not answer within 500 ms`. The distributed ownership check after a heartbeat gap uses the same bound. Up to 1.9.2 they kept serving it; in 1.9.3 a Redis that stopped answering held the request open. On a server with skills that covers a request, not its `tools/call`: which skills limit the session is read from the record, so while the store can't be read, tool calls fail with `SKILL_SESSION_UNKNOWN` (503, retry; since 2.0, BC2-318). A call that finds the record gone, or written by an instance of 1.x, fails the same way, and the session ends there: its next request gets `404`, in distributed mode too, so update all instances that share the store.

A client's `DELETE` answers `204` only once the session's calls in flight have stopped, on every instance asked to close the session, with the exceptions named below: in distributed mode, an owner that is gone; outside it, the instances that are not asked (#1446):

- **Distributed mode:** the `DELETE` is relayed to the session's owner, which closes the session's transport, ending its calls in flight, before it answers. When the receiving pod cannot relay it (its relay channel is not subscribed yet, the owner's heartbeat lapsed, or the session moved while the request was relayed), it asks the owner over the bus to close the session and waits up to 5 s, Redis reads included, for the owner to confirm: a `session-destroyed` answer on the pod's relay channel, or the tombstone the owner leaves on the session's bus entry (`closedBy`, its node id, kept 60 s) when it revokes the session after closing its transport. An entry that is merely gone, or that another pod took over, confirms nothing. Up to 1.14 a bus entry gone counted as the owner's confirmation; so while a pod before 1.15 owns the session and the receiving pod does not listen on its own channel, the `DELETE` answers `503` with `Retry-After` (below) instead of `204`.
- **Several instances sharing a Redis session store (not distributed):** every instance listens on one channel of the store's Redis (`<keyPrefix>session-end:<id>`, where `<id>` is derived from `MCP_SESSION_SECRET`, so only instances with the same secret share it; one more connection per instance). The instance receiving the `DELETE` asks every other listening instance to close the session and waits up to 5 s, publishing the request included, until each one answered; one that held the session closed its transport first. A request not published within the 5 s (logged as `Could not ask the other instances to close the session in time`) leaves the end unconfirmed. On a Redis Cluster the listeners are counted on every node, before and after the request is published; a node that can't be counted leaves the end unconfirmed. While the receiving instance does not listen itself (its subscription is retried with backoff after a failure, logged as `Could not listen for sessions deleted through other instances — retrying in …`), the `DELETE` answers `503` too, as it could not hear the others confirm; one made at startup waits up to 5 s for the subscription. The guarantee stops at the instances that listen: one on a version before 1.14, or one whose own subscription failed, is not asked and does not answer. It drops the session on its next request for it, and a persistent question there checks that the session is still stored before it hands an answer over (when the session is gone the call fails with `QuestionPendingError` and the answer waits for the next call; if the store can't be read within `sessionCheckTimeoutMs`, the answer is handed over). SQLite and Upstash stores have no channel at all: there a `DELETE` reaches only the instance it lands on, as before, with the same store check.

When the owner, or an instance holding the session, does not confirm within those 5 s, or no pod listens on a live owner's channel, the `DELETE` still deletes the stored session but answers `503` with `Retry-After` (`error.data.code` `SESSION_END_UNCONFIRMED`, logged with `did not confirm in time`) instead of `204`: that instance may still be running the session's calls. A retried `DELETE` asks it again and answers `204` once it has closed the session. Up to 1.13 these `DELETE`s answered `204` anyway (in distributed mode after the 5 s, outside it at once) while the other instance's calls ran on. A `DELETE` whose owner is gone (no pod listens on its channel and its heartbeat expired) answers `204` without a confirmation: the owner is taken to have stopped. In distributed mode this is the one `204` without a confirmed close (outside it, instances that are not asked, above, can also still run calls after a `204`): an owner cut off from Redis matches it too, and keeps serving the sessions it holds until it reaches Redis again and drops them (Session Takeover, above), so the session's calls in flight there can still run until then. A request that was recreating the session from the store on some instance when the `DELETE` closed it there does not restore it: it answers `404` (session expired). Since 1.14 that holds too for a request that read the session's record just before the `DELETE` and recreates it after: the recreation checks that the session was not ended on that instance and that its record is still stored, and answers `404` otherwise instead of writing the record back.

An instance or pod that closes a session for a `DELETE` received elsewhere ends it as the receiving one does (since 1.14): the session's `ProviderScope.CONTEXT` instances (the server's and every app's) and its skill session are released there, and the id answers `404` there to anything but `initialize`, which opens it again as on the receiving instance. Up to 1.13 only its transport was closed, and a session opened again with the id on that instance got the ended session's provider instances back (they were kept up to an hour); on the receiving instance an app's provider instances were kept the same way.

A legacy HTTP+SSE session (`GET /sse`) is closed by its `DELETE` like a Streamable HTTP one (since 1.14): its event stream ends and its calls in flight are aborted before the `DELETE` answers `204`. Up to 1.13 its calls ran on and its stream stayed open.

A `DELETE` repeated for a session every other instance already confirmed closed through the same instance, whose record has not been stored again since, answers `204` without asking them again; `DELETE`s of one session sent while the others are being asked share that request and its answer. A `DELETE` after an unconfirmed (`503`) one asks again.

Messages between instances are signed (since 1.14): each one on the session-end channel and on `<keys>ha:notify:{nodeId}` carries `sig`, an HMAC-SHA256 under a key derived from `MCP_SESSION_SECRET`, and an instance acts only on messages that verify, so a message that no instance of the deployment sent ends no session and confirms no end. Give every instance the same `MCP_SESSION_SECRET` (which session ids already need). In distributed mode, during a rolling deploy from a version before 1.14, a 1.14 pod drops the unsigned relay messages of an older pod, while an older pod, which ignores `sig`, still acts on a 1.14 pod's signed ones. So a request an older pod relays to a 1.14 pod does not run there, and one a 1.14 pod relays to an older pod, a `DELETE` included, runs there but its answer is dropped: the 1.14 pod answers `503` with `Retry-After` although the request ran. Until every pod runs 1.14, do not retry a request that changes state, a tool call included, on that `503` alone: confirm its outcome first (in the tool's own records, or with an idempotency key the tool honours), or deploy every pod at once so no two versions relay to each other. A retried `DELETE` is safe. See BC-075.

Since 2.0 a message also says in `sent` which channel it was published on, when, and an id of its own: an instance acts on it once, on that channel, and within a minute of its sending by its own clock (BC2-286). So keep the clocks of the instances in step (NTP), and deploy 2.0 on every instance at once: a 2.0 instance drops the messages of a 1.x one, with the answers described above. With a `keyPrefix` of your own, 1.x and 2.0 pods also find the same stored sessions but not each other's heartbeats, unless you set `redisKeyPrefix` too, and take over each other's sessions while both run.

### Notification Relay

Each pod subscribes to `<keys>ha:notify:{nodeId}` via Redis Pub/Sub. A notification for a session on another pod is published to the channel of the pod that owns it (looked up on the bus) and delivered there; it is never relayed twice. Every message on the channel is signed with a key derived from `MCP_SESSION_SECRET`, and one that does not verify is dropped (since 1.14), as is one sent more than a minute ago or read before (since 2.0).

## Redis Connection, TTL and Recovery

- On `SIGTERM`/`SIGINT` a pod started with `bootstrap()` (or the `distributed` build) shuts down gracefully: it stops accepting connections, stops its heartbeat (deleting the key, so other pods take its sessions over at once), closes its relay, HA Redis connections and channels, gives requests in flight up to 5s, then exits (code 1 if a step fails, after the others still run, or after 10s). `instance.shutdown()` runs the same steps. Disposing the server's scopes, last, closes the session store of `transport.persistence`; up to 1.10 only `createDirect()`'s server closed it, so a store that failed at startup kept retrying and an SQLite one kept its file open. Up to 1.9.1 the HTTP server had no signal handler and a stopped pod's sessions answered `503` until its heartbeat expired.
- HA uses one dedicated client built from the top-level `redis` config (host/port/password/db/tls or `url`, with `cluster` an ioredis `Cluster`) for commands and publishing, plus a second connection for the relay channel subscription (retried 1s→30s until it succeeds). Both reconnect on their own, log errors at a rate-limited interval, and are closed on shutdown. With `redis: { client }` the commands run on your client, which HA never closes, and the subscription on a `duplicate()` of it, which HA opens and closes. Upstash cannot back HA.
- On a Redis Cluster every relay message to one pod's channel is published through the same master, so a relayed response's frames arrive in order, and a pod counts as listening when any node of the cluster has a subscriber on its channel (a cluster's `PUBLISH` reports only its own node's subscribers). The heartbeat and orphan scans list keys with `SCAN` on every master; since 1.14 FrontMCP never sends `KEYS`.
- The orphan scanner reads `<keys>session:`, the same prefix the session store writes, and only runs when `transport.persistence.redis` is set. A claimed session is re-advertised on the bus, so every pod relays its next requests to the claimer, which recreates the transport on the first one.
- Session TTL is `persistence.defaultTtlMs`, then `persistence.redis.defaultTtlMs`, then 1 hour. The pod serving a session refreshes it at most once per quarter TTL.
- An `idempotent` tool's call that a pod was running when it stopped is never run again for its key: its record in `idempotency.store` outlives its lease (the tool's `timeout.executeMs` plus 30 seconds, else 5 minutes), and a repeat on another pod after the lease takes it over, going on from the output `execute()` returned, or answering `IDEMPOTENCY_OUTCOME_UNKNOWN` when it had not returned. Share one Redis (or Upstash) `idempotency.store` across pods; see `create-tool/references/idempotency.md`.
- If Redis is unreachable at startup the server still starts; the session store retries with exponential backoff (1s doubling to 30s) and persistence resumes without a restart.
- `.frontmcp/machine-id` is only read/written in standalone development (never in `distributed` or `serverless`); in Kubernetes the machine ID is `HOSTNAME`. The file is read only when it is a regular file of the user running the server, in a folder of that user's, that no other user can write; a symbolic link at its path is neither read nor written through, and a new file is created with mode 0600.

## Load Balancer Affinity

FrontMCP sets:

- **Cookie**: `__frontmcp_node` on Streamable HTTP initialize — name, `Domain` and `SameSite` come from the deployment's `server.cookies` (`affinity`, `domain`, `sameSite`) in `frontmcp.config`; keep the load balancer's cookie name in step
- **Header**: `X-FrontMCP-Machine-Id` on every distributed response (initialize, message POSTs, DELETE, stateless and MCP 2026-07-28 requests, SSE, `/healthz`, `/readyz`, `/metrics` and 404s). The Express host and the web-fetch handler add it next to the security headers; the session flows also set it in the hookable `applyNodeHeaders` stage, and `http:request` in `applyDeleteNodeHeaders` for `DELETE`, so a relayed request (DELETE included) names the session's owner (up to 1.9.1 a relayed DELETE named the relaying pod). Only distributed mode (`FRONTMCP_DEPLOYMENT_MODE=distributed`) sends it

Affinity is an optimization: without it a request on the wrong pod is relayed to the owner (one Redis round trip each way). Several instances that share a Redis session store outside distributed mode relay nothing: there a client's answer to `roots/list` (`NotificationService.listRoots()` over Streamable HTTP) has to reach the instance that asked, so it needs affinity, while the answer to an elicitation goes through the elicitation store (but for an error, which counts only on the instance that asked: without affinity the tool waits for its timeout). NGINX sticky session example:

```nginx
upstream mcp_backend {
    hash $cookie___frontmcp_node consistent;
    server pod-1:3000;
    server pod-2:3000;
    server pod-3:3000;
}
```

## Common Patterns

| Pattern           | Correct                               | Incorrect                     | Why                                               |
| ----------------- | ------------------------------------- | ----------------------------- | ------------------------------------------------- |
| Heartbeat TTL     | `heartbeatTtlMs: 30000` (3x interval) | `heartbeatTtlMs: 10000` (1x)  | Too low causes false-positive pod death detection |
| Redis connections | Dedicated pub/sub + data connections  | Shared single connection      | Pub/Sub blocks the connection                     |
| Machine ID        | Let K8s set HOSTNAME                  | Override HOSTNAME in pod spec | Breaks session ownership mapping                  |

## Errors

| Error                          | When                                                                                        | Solution                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `SessionOwnerUnreachableError` | `503` + `Retry-After`: owner alive by heartbeat but did not answer the relay (just stopped) | Retry after `Retry-After` seconds; by then the owner answers or is taken over |
| `SessionClaimConflictError`    | Takeover lost to a pod that is gone too, or the session expired (client gets `404`)         | None — a lost race against a live pod is relayed to it instead                |
| `HaConfigurationError`         | Redis not configured for distributed mode                                                   | Add `redis` to `@FrontMcp()` config                                           |

## Verification Checklist

### Configuration

- [ ] `FRONTMCP_DEPLOYMENT_MODE=distributed` set in deployment
- [ ] Same `MCP_SESSION_SECRET` on every pod, and clocks in step (NTP)
- [ ] Redis accessible from all pods
- [ ] `heartbeatTtlMs` >= 2x `heartbeatIntervalMs`
- [ ] Transport persistence configured with Redis

### Runtime

- [ ] `redis-cli --scan --pattern "*:ha:heartbeat:*"` shows entries for each pod
- [ ] `redis-cli PUBSUB CHANNELS "*:ha:notify:*"` lists one channel per pod
- [ ] A request sent to a pod that does not own the session is answered (relayed; `X-FrontMCP-Machine-Id` names the owner)
- [ ] Killing a pod results in its heartbeat expiring within TTL
- [ ] Surviving pods claim orphaned sessions after takeover grace period (`redis-cli HGETALL "<keys>bus:session:<id>"` names the new owner)
- [ ] `/healthz` and `/readyz` return healthy on all pods

## Troubleshooting

| Problem                                                                                           | Cause                                          | Solution                                                                                                                                          |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `503` "did not answer the relayed request"                                                        | Owner just stopped (heartbeat not expired yet) | Expected for up to `heartbeatTtlMs`; the client retries after `Retry-After` and the session is taken over                                         |
| Every relayed request answers `503`, and the owner logs `Dropped a message from another instance` | Clocks more than a minute apart                | Run NTP on every host (since 2.0 a message is read within a minute of its sending)                                                                |
| `404` on another pod for a live session                                                           | Pods use different `MCP_SESSION_SECRET`        | Give every pod the same `MCP_SESSION_SECRET`                                                                                                      |
| Sessions not transferred after pod death                                                          | `heartbeatTtlMs` too high                      | Lower TTL while keeping >= 2x interval (e.g., 20-30s for a 10s interval)                                                                          |
| `HaConfigurationError` on startup                                                                 | Missing Redis config                           | Add `redis` to `@FrontMcp()` decorator                                                                                                            |
| Duplicate notifications                                                                           | Shared Redis subscriber connection             | Use dedicated connections per relay                                                                                                               |
| Sessions expire too early or too late                                                             | TTL not configured                             | Set `transport.persistence.defaultTtlMs` (or `persistence.redis.defaultTtlMs`); default is 1 hour and slides while the owning pod serves requests |
| Redis was down when pods started                                                                  | Startup connect failed                         | Nothing to do: the session store reconnects with backoff (1s to 30s) and `/readyz` turns 200                                                      |
| Session takeover race failures                                                                    | High pod count + simultaneous restarts         | Increase `takeoverGracePeriodMs`                                                                                                                  |

## Examples

| Example                                                                              | Level        | Description                                                                          |
| ------------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------ |
| [`ha-kubernetes-3-replicas`](../examples/distributed-ha/ha-kubernetes-3-replicas.md) | Intermediate | Deploy FrontMCP with 3 replicas, Redis, and automatic session failover on Kubernetes |

> See all examples in [`examples/distributed-ha/`](../examples/distributed-ha/)

## Reference

- [Documentation](https://frontmcp.dev/reference/deployment/high-availability)
- Related skills: `frontmcp-deployment`, `frontmcp-config`, `deploy-to-node`
