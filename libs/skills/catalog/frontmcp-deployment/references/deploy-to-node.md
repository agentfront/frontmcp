---
name: deploy-to-node
description: Deploy a FrontMCP server as a standalone Node.js app with Docker and process managers
---

# Deploy a FrontMCP Server to Node.js

This skill walks you through deploying a FrontMCP server as a standalone Node.js application, optionally containerized with Docker for production use.

## When to Use This Skill

### Must Use

- Deploying a FrontMCP server to a VPS, dedicated server, or bare-metal infrastructure
- Running a long-lived Node.js process that needs full control over the runtime environment
- Containerizing a FrontMCP server with Docker or Docker Compose for self-hosted production

### Recommended

- Using PM2 or systemd to manage a FrontMCP process with automatic restarts
- Deploying behind NGINX or another reverse proxy for TLS termination and load balancing
- Running in environments where serverless cold starts are unacceptable

### Skip When

- Deploying to Vercel -- use `deploy-to-vercel` instead
- Deploying to AWS Lambda -- use `deploy-to-lambda` instead
- You need zero-ops serverless scaling and do not require persistent connections or long-running processes

> **Decision:** Choose this skill when you need a persistent Node.js process with full infrastructure control; choose a serverless skill when you want managed scaling.

## Prerequisites

- Node.js 24 or later
- Docker and Docker Compose (recommended for production)
- A FrontMCP project ready to build

## Step 1: Build the Server

```bash
frontmcp build --target node
```

This compiles your TypeScript source and writes the output to `dist/node/`: a CommonJS bundle at `dist/node/<name>.bundle.js` (`<name>` is the `name` in `frontmcp.config`, or the unscoped `package.json` name without a config file), a `dist/node/<name>` runner script, an `install-<name>.sh`, and a `package.json`. The bundle holds your code and most of its dependencies. It loads `@frontmcp/*`, `reflect-metadata` and native addons from `node_modules`, so run it in the project, or where the packages of that `package.json` are installed. The same `package.json` marks the bundle as CommonJS, so a project with `"type": "module"` builds too (since 1.15.14): copy it along with the bundle. The examples below use `my-server` as `<name>`.

## Step 2: Dockerfile (Multi-Stage)

Create a multi-stage `Dockerfile` in your project root:

```dockerfile
# Stage 1: Build
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY . .
RUN npx frontmcp build --target node

# Stage 2: Production
FROM node:24-alpine AS production
WORKDIR /app
ENV NODE_ENV=production
# The server binds 127.0.0.1 by default, which a published container port cannot reach.
ENV FRONTMCP_BIND_ADDRESS=all
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json /app/yarn.lock ./
RUN yarn install --frozen-lockfile --production && yarn cache clean
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "dist/node/my-server.bundle.js"]
```

The first stage installs all dependencies and builds the project. The second stage copies only the compiled output and production dependencies into a slim image.

## Step 3: Docker Compose with Redis

Create a `docker-compose.yml` for a complete deployment with Redis:

```yaml
version: '3.9'

services:
  frontmcp:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - '${PORT:-3000}:3000'
    environment:
      - NODE_ENV=production
      - PORT=3000
      # The server binds 127.0.0.1 by default, which a published container port cannot reach.
      - FRONTMCP_BIND_ADDRESS=all
      - MCP_SESSION_SECRET=${MCP_SESSION_SECRET:?set it to the output of openssl rand -hex 32}
      - REDIS_URL=redis://redis:6379
      - LOG_LEVEL=info
    depends_on:
      redis:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:3000/healthz']
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s

  redis:
    image: redis:7-alpine
    volumes:
      - redis-data:/data
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 10s
      timeout: 3s
      retries: 5
    restart: unless-stopped

volumes:
  redis-data:
```

Deploy with:

```bash
# Compose reads .env
echo "MCP_SESSION_SECRET=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

## Step 4: Environment Variables

Create a `.env` file or set variables in your deployment environment:

```bash
# Server
PORT=3000
NODE_ENV=production
# The server binds 127.0.0.1 by default. Set this only when it must be reachable
# from another host — a container, a VM, direct access. Behind a reverse proxy on
# the same machine, leave it unset.
FRONTMCP_BIND_ADDRESS=all
# Encrypts the session ids of clients before MCP 2026-07-28, which a production server needs to start (openssl rand -hex 32)
MCP_SESSION_SECRET=replace-with-your-secret

# Redis (required for session storage in production)
REDIS_URL=redis://localhost:6379

# Logging
LOG_LEVEL=info
```

| Variable                 | Description                                                                                                                                                                                 | Default                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `PORT`                   | HTTP port for the server, unless `http.port` is set. Read before `ConfigPlugin` loads `.env`: a `PORT` there applies only with `ConfigPlugin.init({ applyPort: true })` (in 2.0 by default) | `3000`                                          |
| `NODE_ENV`               | Runtime environment                                                                                                                                                                         | `development`                                   |
| `REDIS_URL`              | Redis connection string for storage                                                                                                                                                         | (none)                                          |
| `FRONTMCP_BIND_ADDRESS`  | Network interface to bind: `all`, `loopback`, or a literal address                                                                                                                          | `loopback` (`127.0.0.1`)                        |
| `FRONTMCP_ALLOWED_HOSTS` | The `Host` names the server answers, with commas between them; it refuses every other with `403 Invalid Host header`                                                                        | the loopback names on a loopback bind, else any |
| `MCP_SESSION_SECRET`     | Encrypts session ids; with `NODE_ENV=production` the server refuses to start without it, unless `transport.protocol` or `transport.defaultProtocolVersion` leaves sessions out              | (none)                                          |
| `LOG_LEVEL`              | Logging verbosity                                                                                                                                                                           | `info`                                          |

## Step 5: Health Checks

FrontMCP servers expose `/healthz` by default (configurable via `health.healthzPath`). `/health` is registered as a legacy alias for backwards compatibility unless `healthzPath` is explicitly set to `/health`:

```bash
curl http://localhost:3000/healthz
# Response: { "status": "ok", "uptime": 12345 }

# /health works too (legacy alias) — prefer /healthz for new infra
curl http://localhost:3000/health
```

For Docker, the `HEALTHCHECK` directive in the Dockerfile and the `healthcheck` block in Compose handle this automatically. Point your load balancer or orchestrator at `/healthz` for liveness checks.

## Step 6: PM2 for Bare Metal

When running without Docker, use PM2 as a process manager:

```bash
# Install PM2 globally
npm install -g pm2

# The bundle does not read .env itself (the dist/node/my-server runner reads the one next to it)
set -a; . ./.env; set +a

# Start the server with cluster mode (one instance per CPU core)
pm2 start dist/node/my-server.bundle.js --name frontmcp-server -i max

# Save the process list for auto-restart on reboot
pm2 save
pm2 startup
```

The `-i max` flag runs one instance per CPU core for optimal throughput.

## Step 7: NGINX Reverse Proxy

Place NGINX in front of the server for TLS termination:

```nginx
server {
    listen 443 ssl;
    server_name mcp.example.com;

    ssl_certificate     /etc/ssl/certs/mcp.example.com.pem;
    ssl_certificate_key /etc/ssl/private/mcp.example.com.key;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`Host $host` passes on the public name, and a server on `127.0.0.1` answers only the loopback names: every request gets
`403 {"error":"Forbidden","message":"Invalid Host header"}` until the name is listed.

```bash
FRONTMCP_ALLOWED_HOSTS=mcp.example.com,127.0.0.1:3000
```

The list replaces the loopback names. `127.0.0.1:3000` keeps a health check on the same machine working, which asks for
`http://127.0.0.1:3000/healthz`; without it, that check gets the `403`. It replaces the check of the `Origin` header too:
set `http.security.dnsRebindingProtection.allowedOrigins` to keep that one (see `configure-http` in `frontmcp-config`).

## Resource Limits

Set appropriate limits in Docker Compose for production:

```yaml
services:
  frontmcp:
    deploy:
      resources:
        limits:
          memory: 512M
          cpus: '1.0'
        reservations:
          memory: 256M
          cpus: '0.5'
```

## Common Patterns

| Pattern                   | Correct                              | Incorrect                               | Why                                                                                   |
| ------------------------- | ------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------- |
| Build command             | `frontmcp build --target node`       | `tsc && node dist/main.js`              | The FrontMCP build writes `dist/node/<name>.bundle.js` with the deployment's defaults |
| Docker base image         | `node:24-alpine` (multi-stage)       | `node:24` (single stage with dev deps)  | Multi-stage keeps the production image small and secure                               |
| Process manager           | PM2 with `-i max` cluster mode       | Running the bundle directly via `nohup` | PM2 handles restarts, logging, and multi-core clustering                              |
| Redis hostname in Compose | Service name `redis`                 | `localhost` or `127.0.0.1`              | Containers communicate via Docker's internal DNS, not localhost                       |
| Environment config        | `.env` file or orchestrator env vars | Hardcoded values in source code         | Keeps secrets out of the codebase and allows per-environment config                   |

## Verification Checklist

**Build**

- [ ] `frontmcp build --target node` completes without errors
- [ ] `dist/node/<name>.bundle.js` exists and is runnable with `node dist/node/<name>.bundle.js`

**Docker**

- [ ] `docker compose up -d` starts all services without errors
- [ ] `docker compose ps` shows all containers as healthy
- [ ] `curl http://localhost:3000/healthz` returns `{"status":"ok"}`

**Production Readiness**

- [ ] `NODE_ENV` is set to `production`
- [ ] Redis is reachable and `REDIS_URL` is configured
- [ ] Resource limits (memory, CPU) are defined in Compose or the orchestrator
- [ ] NGINX or another reverse proxy handles TLS termination
- [ ] Logs are collected and rotated (Docker log driver or PM2 log rotation)

## Troubleshooting

| Problem                              | Cause                                             | Solution                                                                                    |
| ------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Port already in use                  | Another process is bound to the same port         | Change the `PORT` environment variable or stop the conflicting process with `lsof -i :3000` |
| Redis connection refused             | Redis is not running or `REDIS_URL` is wrong      | Verify Redis is running; in Docker Compose use the service name (`redis`) as the hostname   |
| `403 Invalid Host header`            | The `Host` is not one the server answers          | Add it to `FRONTMCP_ALLOWED_HOSTS`, with the health check's own host                        |
| Container answers nothing            | The server binds `127.0.0.1` inside the container | Set `FRONTMCP_BIND_ADDRESS=all`                                                             |
| `SESSION_SECRET_REQUIRED` at startup | `MCP_SESSION_SECRET` is not set in production     | Set it to the output of `openssl rand -hex 32`                                              |
| Health check failing                 | Server has not finished starting                  | Increase `start_period` in the Docker health check to give the server more startup time     |
| Out of memory (OOM kill)             | Container memory limit is too low                 | Increase the memory limit in Docker or set `NODE_OPTIONS="--max-old-space-size=1024"`       |
| PM2 not restarting on reboot         | Startup hook was not saved                        | Run `pm2 save && pm2 startup` to persist the process list across reboots                    |

## Examples

| Example                                                                                | Level        | Description                                                                                               |
| -------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------- |
| [`docker-compose-with-redis`](../examples/deploy-to-node/docker-compose-with-redis.md) | Basic        | Deploy a FrontMCP server with Redis using Docker Compose for production.                                  |
| [`pm2-with-nginx`](../examples/deploy-to-node/pm2-with-nginx.md)                       | Intermediate | Deploy a FrontMCP server on bare metal using PM2 for process management and NGINX for TLS termination.    |
| [`resource-limits`](../examples/deploy-to-node/resource-limits.md)                     | Advanced     | Configure resource limits, health checks, and environment variables for a production FrontMCP deployment. |

> See all examples in [`examples/deploy-to-node/`](../examples/deploy-to-node/)

## Reference

- **Docs:** https://frontmcp.dev/reference/deployment/production-build
- **Related skills:** `deploy-to-vercel`, `deploy-to-lambda`
