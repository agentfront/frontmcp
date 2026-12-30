---
name: mcp-client-integration
description: Configure MCP clients (Claude Desktop, Claude Code, Cursor, VS Code) to connect to a FrontMCP server via stdio, HTTP, or Unix socket
---

# MCP Client Integration

Configure MCP clients to connect to your FrontMCP server. Covers all transport types (stdio, HTTP, Unix socket) and all major clients (Claude Desktop, Claude Code, Cursor, VS Code).

## When to Use This Skill

### Must Use

- Configuring `.mcp.json`, `claude_desktop_config.json`, or any MCP client config file to point at a FrontMCP server
- Publishing a FrontMCP server to npm for use with `npx` and `--stdio`
- Setting up a local daemon for IDE integration

### Recommended

- Choosing between stdio, HTTP, and Unix socket transport for your deployment scenario
- Passing environment variables or auth tokens to your server from the MCP client config

### Skip When

- Building the server itself (see `frontmcp-development`)
- Configuring server-side transport options (see `frontmcp-config` → `configure-transport`)
- Deploying to cloud platforms (see `deploy-to-vercel`, `deploy-to-lambda`)

> **Decision:** Use this skill when you have a working FrontMCP server and need to connect an MCP client to it.

## Transport Selection

| Scenario                              | Transport   | Server Command                      | Config Key                          |
| ------------------------------------- | ----------- | ----------------------------------- | ----------------------------------- |
| npm package for public distribution   | Stdio       | `npx my-server --stdio`             | `command` + `args`                  |
| Local CLI binary for personal use     | Stdio       | `./my-server --stdio`               | `command` + `args`                  |
| Several sessions share one process    | Stdio       | `node dist/shared.js` (`runShared`) | `command` + `args`                  |
| Remote/cloud server                   | HTTP        | `my-server serve -p 3000`           | `type: "http"`, `url`               |
| Local persistent daemon (low latency) | Unix Socket | `my-server daemon start`            | `type: "http"`, `url`, `socketPath` |
| Background daemon on specific port    | HTTP        | `my-server daemon start -p 4000`    | `type: "http"`, `url`               |
| Vibe coding with AI agent (dev mode)  | HTTP        | `frontmcp dev`                      | `type: "http"`, `url`               |

> **About `daemon` subcommands:** `daemon start | stop | status | logs` are subcommands of the **CLI binary you build with `frontmcp build --target cli`** — the build emits them into your CLI executable. They are NOT subcommands of the global `frontmcp` CLI itself. The framework-level equivalent is `frontmcp socket <entry>` (with `-b` for background, `-s` for socket path). Use whichever matches the binary the user installs.

## Development with AI Coding Agents

When building a FrontMCP server with a coding agent (Claude Code, Cursor, Windsurf), use **HTTP transport with `frontmcp dev`** for live hot reload. The agent edits code, the server auto-restarts, and the MCP client reconnects — no manual restart needed.

### Setup

1. Start the dev server: `npm run dev` (or `frontmcp dev`)
2. Register in `.mcp.json`:
   ```json
   {
     "mcpServers": {
       "my-server": {
         "type": "http",
         "url": "http://localhost:3000/mcp"
       }
     }
   }
   ```
3. Code and iterate — every file save triggers a server reload

> **The endpoint path must match the `url`.** `frontmcp dev` serves the MCP
> endpoint at `transport.http.path` from `frontmcp.config.ts` (default `/`). The
> `url` above ends in `/mcp`, so set `transport: { default: 'http', http: { path: '/mcp' } }`
> in `frontmcp.config.ts` — otherwise the client hits `/mcp` while the server
> listens on `/` and every request 404s (issue #446). `dev` honors the configured
> path (it propagates it to the server via `FRONTMCP_HTTP_ENTRY_PATH`), and the
> generated `clients.*.url` derives from the same `transport.http.path`, so
> `frontmcp eject` and `dev` stay in sync. (A hard-coded
> `@FrontMcp({ http: { entryPath } })` in metadata wins over both — keep them aligned.)

### Why HTTP for development (not stdio)

- **Hot reload:** Server restarts on file change (~200ms), client reconnects automatically
- **Multiple clients:** Agent + MCP Inspector + you can all connect simultaneously
- **Debugging:** Logs visible in terminal, Inspector UI available via `npm run inspect`
- **Persistence:** Server stays running across edits, no new process per connection

### `frontmcp dev --stdio` bridge (issue #399)

If the client must speak stdio (MCPB-installed bundles, certain Claude Code configurations) and you still want the dev hot-reload loop, run the first-party watch-aware stdio bridge — replaces the third-party `mcp-remote` recipe:

```bash
frontmcp dev --stdio                  # HTTP loopback under the hood
frontmcp dev --stdio --serve          # stdio-over-pipe (no HTTP listener)
```

A `2026-07-28` client needs `--serve`: the HTTP-loopback bridge forwards its messages without the mirrored request headers, so the server refuses them with `-32020`. For a server with channels the bridge answers them itself with `-32022` and the server's earlier revisions, so a client that speaks both eras, such as Claude Code, falls back to `initialize`.

Wire the client at the bridge (for a `2026-07-28` client, add `"--serve"` to `args`):

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "frontmcp", "dev", "--stdio"]
    }
  }
}
```

Bridge guarantees:

- Stdout is 100% JSON-RPC frames; diagnostics go to `.frontmcp/dev.log` in the project root (override with `--log-file`), a file only you can read, start-up notices (port picked, `.env` loaded) to stderr.
- A line on stdin longer than 10 MiB, the line limit of the MCP SDK's stdio transport, is answered with a `-32700` parse error (`data.reason: 'frame_too_large'`) and skipped, and the next line is read (since 1.14; up to 1.13 the bridge kept a line of any length).
- Same project setup as `frontmcp dev`: `frontmcp.config.*` (from any subfolder), `entry`, `transport.http.port` / `path`, `env` overlays and `.env`. The server gets `PORT` + `FRONTMCP_HTTP_ENTRY_PATH`; with no port chosen anywhere the bridge picks a free loopback port.
- The server reports the port and MCP path it really serves (`__FRONTMCP_BOOTSTRAP_COMPLETE__ {"port":…,"path":…}` on stderr), so values hard-coded in `@FrontMcp({ http })` work. The bridge waits for that line: a connection to the port counts as ready only with an `@frontmcp/sdk` older than 1.3.0, which doesn't write it (up to 1.12.2 a connection counted after 1.5 s with any SDK, so another process on the port could be taken for the server).
- A server on `@FrontMcp({ http: { socketPath } })` needs `--serve`: the HTTP loopback reaches TCP ports only, so the bridge stops a server that reports a socket, says so on stderr, and answers buffered requests with `dev_reload_deadline` carrying that message.
- The client stays connected across reloads: the bridge uses the `mcp-session-id` the server issues, replays the client's `initialize` handshake on the restarted server, then sends `notifications/tools/list_changed` (and resources/prompts when advertised). Server-side session state starts fresh on each reload.
- What the server sends on its own reaches the client: after `initialize`, and after each replayed one, the HTTP-loopback bridge opens the session's notification stream (`GET` with the `mcp-session-id`) and writes every message on it to stdout (`list_changed`, log lines, resource updates). With `--serve` the server writes them to the pipe itself.
- A Claude Code channel works in both modes (see `channel-claude-code` in `frontmcp-channels`): the HTTP-loopback bridge declares `experimental['claude/channel']` on the `initialize` it forwards, and a restarted server's events arrive on the new session's stream.
- Buffered RPCs during reload drain in FIFO once the new server is ready and initialized. A server that rejects the replayed handshake is a failed reload: it is stopped, and buffered RPCs wait for the next save or answer `dev_reload_deadline`.
- Reload deadline + buffer overflow surface structured errors (`dev_server_unreachable` / `dev_buffer_full` / `dev_reload_deadline` — codes -32099 / -32098 / -32097) so the client spinner clears instead of hanging.
- Closing stdin or `SIGINT` / `SIGTERM` stops the server and everything it started.

`--serve` runs the entry with the project's `tsx` (`node --import tsx`) so the server owns the IPC channel — keep `tsx` in devDependencies (scaffolded projects have it).

Flags: `--stdio`, `--serve`, `--log-file <path>`, `--buffer-size <n>` (default 8), `--reload-deadline-ms <ms>` (default 30000), `-p <port>` (HTTP-mode loopback; default `transport.http.port`, then `PORT`, then a free port), `--auto-port`.

### `frontmcp dev --tunnel`: a public URL for ChatGPT and Claude

Web clients (ChatGPT connectors, Claude custom connectors) reach a server over public HTTPS. `frontmcp dev --tunnel`
opens one to the dev server and prints its MCP URL:

```bash
npm install --save-dev @ngrok/ngrok      # once; the tunnel runs inside the CLI, no binary
export NGROK_AUTHTOKEN=...               # your own account's token (keep it in .env.local)
frontmcp dev --tunnel                    # [dev] public MCP URL: https://<name>.ngrok.app/mcp
frontmcp dev --tunnel --tunnel-domain calm-otter.ngrok.app   # or NGROK_DOMAIN: the same URL on every restart
```

- The provider is ngrok (`--tunnel ngrok`, the default); it carries streamed (SSE) answers. Other providers plug into
  the same `TunnelProvider` interface.
- The tunnel forwards to the port `frontmcp dev` picked, which goes to the server as `PORT`, ahead of a port hard-coded
  in `@FrontMcp({ http: { port } })`, so the public URL always reaches the server.
- While the tunnel is up the server runs with `FRONTMCP_PUBLIC_URL` set to the tunnel's URL (issuer, protected-resource
  metadata, MCP Apps origins) and the tunnel's host added to `FRONTMCP_ALLOWED_HOSTS`, so sign-in works when auth is on.
- The token is read by ngrok from `NGROK_AUTHTOKEN`; the CLI never prints it. Without it, or without `@ngrok/ngrok`,
  `--tunnel` stops with what to install or set.
- Reserve a free static domain in the ngrok dashboard and pass it, so the connector you add in a client keeps working.

## Stdio Transport

The most common transport. The MCP client spawns your server as a child process and communicates via stdin/stdout JSON-RPC.

**Key points:**

- Pass `--stdio` flag to the binary (detected before CLI framework loads)
- All logs are automatically redirected to stderr and `~/.frontmcp/logs/`, a folder only the user the server runs as can read. For a log collector that runs as another user, set `FRONTMCP_LOG_DIR` to a folder with the access you choose
- stdout contains ONLY MCP JSON-RPC protocol messages
- One client per process (no multiplexing); to serve several sessions from one process, see `shared-local-server`
- Every MCP revision on one connection: `initialize` clients (`2024-11-05` …
  `2025-11-25`) and `2026-07-28` clients (`server/discover`, per-request `_meta`);
  see `protocol-versions`
- **Stdio binds no TCP port** — the HTTP server is disabled, so multiple stdio
  instances of the same server run without an `EADDRINUSE` conflict
- **No orphans** — when stdin ends (the client closed it or exited) or the parent
  process exits, the server runs its graceful shutdown (providers' `onShutdown()`
  included) and exits 0, as on `SIGTERM`. The parent is checked once a second.
  When stdin ends, the requests still in flight are answered first (for up to
  2 seconds), so `cat requests.jsonl | dist/node/my-server --stdio` gets every reply.
  `lifecycle: { exitWhenOrphaned: false }` turns this off
- **Caller identity** — callers are anonymous unless `auth.stdio` names one
  (from 2.0): `identity: 'env'` verifies the token in `FRONTMCP_STDIO_TOKEN`
  (set it in the client config's `env`) with the server's auth mode,
  `'os-user'` names the OS user, a function builds claims from the environment.
  See `configure-auth`

### npx (published npm package)

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "my-frontmcp-server", "--stdio"],
      "env": {
        "API_KEY": "sk-xxxxx"
      }
    }
  }
}
```

### Local binary

```json
{
  "mcpServers": {
    "my-server": {
      "command": "/path/to/my-server",
      "args": ["--stdio"]
    }
  }
}
```

### Node.js CLI bundle

Run the **CLI bundle** (`frontmcp build --target cli`) — it parses `--stdio`
itself before any framework initialization:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "node",
      "args": ["/path/to/dist/cli/my-server-cli.bundle.js", "--stdio"]
    }
  }
}
```

### Server runner (`--target node`)

`frontmcp build --target node` emits a runner at `dist/node/<name>`. Pass
`--stdio` to serve over stdin/stdout instead of HTTP — the runner sets
`FRONTMCP_STDIO=1`, so the server connects over stdio and binds no port:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "/path/to/dist/node/my-server",
      "args": ["--stdio"]
    }
  }
}
```

> The bundle itself honors the flag too: `node dist/node/my-server.bundle.js --stdio`
> serves stdio and binds no port (and, run directly, it serves MCP at
> `transport.http.path` like the runner does).

## HTTP Transport

Connect to a running FrontMCP HTTP server. The server must be started separately.

```json
{
  "mcpServers": {
    "my-server": {
      "type": "http",
      "url": "http://localhost:3005/mcp"
    }
  }
}
```

With authentication:

```json
{
  "mcpServers": {
    "my-server": {
      "type": "http",
      "url": "https://my-server.example.com/mcp",
      "headers": {
        "Authorization": "Bearer token-here"
      }
    }
  }
}
```

## Unix Socket Transport

Connect to a FrontMCP daemon running on a Unix socket. Start the daemon first with `my-server daemon start`.

```json
{
  "mcpServers": {
    "my-server": {
      "type": "http",
      "url": "http://localhost/",
      "socketPath": "/Users/you/.frontmcp/sockets/my-server.sock"
    }
  }
}
```

The `url` hostname is ignored for Unix sockets; only the path is used for HTTP routing. It must be the server's `http.entryPath`: `/` by default, `/mcp` with `@FrontMcp({ http: { entryPath: '/mcp' } })`.

## Publishing to npm

1. Build: `frontmcp build --target cli --js`
2. Set `bin` in `package.json`:
   ```json
   { "bin": { "my-server": "./dist/cli/my-server-cli.bundle.js" }, "files": ["dist/cli"] }
   ```
   The bundle loads `@frontmcp/sdk`, `reflect-metadata` and `@modelcontextprotocol/client` from `node_modules`: list the
   three in `dependencies`, where a user's npm installs them, not in `devDependencies`.
3. Publish: `npm publish`
4. Users configure: `{ "command": "npx", "args": ["-y", "my-server", "--stdio"] }`

## Client Config File Locations

| Client         | File                         | Location                                        |
| -------------- | ---------------------------- | ----------------------------------------------- |
| Claude Code    | `.mcp.json`                  | Project root or `~/.claude/.mcp.json`           |
| Claude Desktop | `claude_desktop_config.json` | `~/Library/Application Support/Claude/` (macOS) |
| Cursor         | `.cursor/mcp.json`           | Project root                                    |
| VS Code        | `.vscode/mcp.json`           | Project root                                    |
| Windsurf       | `mcp_config.json`            | `~/.codeium/windsurf/`                          |

## Claude Code plugin install (issue #411)

For Claude Code specifically, you can ship the whole server — MCP entry +
prompts (as slash commands) + `@Skill`s — as a single Claude Code plugin
folder, registered in one command. This is the recommended path when you
want users to enable/disable the server from `/plugins` rather than
hand-edit `.mcp.json`.

### From a project source (dev tool)

```bash
# At a FrontMCP project root — emits .claude/plugins/<name>/ in cwd
frontmcp plugin install --claude

# Inspect the plan without writing
frontmcp plugin install --claude --dry-run

# Also add a Codex [mcp_servers.<name>] table to ~/.codex/config.toml
frontmcp plugin install --claude --codex

# The MCP server command: a program, optionally with its arguments
frontmcp plugin install --claude --command "npx -y my-server --stdio"

# Report install state
frontmcp plugin status --claude

# Remove what install wrote (preserves user-added files)
frontmcp plugin uninstall --claude
```

### From a built bin (end-user)

Every CLI built with `frontmcp build --target cli` inherits the same
behavior under its `install` verb (no new top-level verb):

```bash
my-bin install -p claude              # write .claude/plugins/my-bin/
my-bin install -p claude --scope user # ~/.claude/plugins/my-bin/
my-bin install -p claude -p codex     # both providers in one call
my-bin install --status               # report state per provider, and the skills by kind
my-bin install --refresh-skills       # rewrite only the Skilled OpenAPI bundle skills
my-bin uninstall -p claude            # remove only managed files
```

On a server that uses the Skilled OpenAPI plugin, install also writes the
bundle's skills, read from the running server as the logged-in caller, each
with ready `my-bin execute <actionId> --input '<json>'` lines. They are kept
apart from the server's own `@Skill`s, and `--refresh-skills` rewrites only
them after the bundle changes. See `build-for-cli`, "Teaching a coding agent
the bundle skills".

The MCP server entry restarts the bin that ran `install`:

- Started by name from a `PATH` directory (a global npm install, or the
  symlink `my-bin install` creates): the entry is that name, e.g.
  `{ "command": "my-bin", "args": ["serve", "--stdio"] }`, whatever the bin is
  called in `package.json`.
- Anywhere else (`./dist/cli/my-bin`, npx's cache): absolute paths, i.e.
  `node /abs/dist/cli/my-bin-cli.bundle.js serve --stdio`, or the single
  executable's own path. The command is printed on install.
- `--command "<program> [args…]"` overrides it. A lone program keeps
  `serve --stdio`; a program followed by arguments replaces them. Quote words
  that contain spaces, as in a shell.

`_meta.frontmcp.installedBy` in `plugin.json` names the frontmcp version that
built the bin.

### Codex entry

`-p codex` / `--codex` adds a table to `~/.codex/config.toml`, between markers
so uninstall removes exactly what install wrote. The per-bin `<bin> install -p codex`
also writes the skills, both kinds, to `.codex/skills/<bin>/<skill>/SKILL.md`
(`~/.codex/skills/<bin>/` with `--scope user`), recorded in
`.codex/skills/<bin>/.frontmcp.json`; `<bin> uninstall -p codex` removes them.
Up to 1.11.0 it wrote no skills.

```toml
# frontmcp:codex-start:my-bin
[mcp_servers.my-bin]
command = "my-bin"
args = ["serve", "--stdio"]
env_vars = ["MY_TOKEN"]          # one per --env; Codex forwards them from its environment
# frontmcp:codex-end:my-bin
```

- A name that is not a bare TOML key is quoted: `[mcp_servers."my.server"]`.
- Install and uninstall also rewrite entries written by frontmcp 1.9.4 and
  earlier, whose `[[mcp_servers]]` array shape made Codex refuse the whole
  config. Nothing outside frontmcp's markers is changed.
- If `config.toml` already defines `[mcp_servers.<name>]` outside the markers,
  install stops and changes nothing: remove that table (or rename the server)
  and run install again.

### What gets written

```text
.claude/plugins/<bin>/
├── .claude-plugin/plugin.json   # name, version, mcpServers, skills, _meta.frontmcp.managedFiles
├── commands/<prompt>.md         # one per @Prompt the server advertises
└── skills/<name>/SKILL.md       # one per @Skill, with references/examples/scripts/assets subdirs,
                                 # and one per Skilled OpenAPI bundle skill (per-bin install)
```

`plugin.json` lists both kinds in `skills`; `_meta.frontmcp.bundleSkills`
names the bundle skills' folders and the bundle version they were read from.

### SKILL.md frontmatter synthesis

Claude Code's filesystem loader discovers skills via the YAML frontmatter at
the top of each `SKILL.md` (`name`, `description`, optional `tags`,
`license`). A `@Skill`-decorated entry typically points
`instructions.file` at a plain markdown body **without** frontmatter, so the
install flow composes the frontmatter from the decorator metadata before
writing the file:

- `name` and `description` come from `@Skill({ name, description })`.
- `tags` and `license` are forwarded when present.
- The instruction file body is copied verbatim AFTER the synthesized
  frontmatter block.
- If the instruction file **already starts with `---`**, the existing
  frontmatter is preserved as-is — the author is treated as authoritative.

Skill names are validated against the same allowlist as plugin names
(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`) before any filesystem write, so a malicious
`@Skill({ name: '../escape' })` cannot land outside the plugin tree. A
Skilled OpenAPI bundle skill's folder is its name in kebab-case instead
(`Guarded action` → `guarded-action`), with `-2`, `-3` and so on for a folder
already taken, and its `SKILL.md` keeps the display name.

### Idempotency

Re-runs are idempotent: any file not listed in `_meta.frontmcp.managedFiles`
(including unknown top-level keys the user added to `plugin.json`, like
`hooks` or extra `mcpServers`) is preserved. Use `--dry-run` to inspect
the planned tree before writing.

## Common Patterns

| Pattern     | Correct                        | Incorrect              | Why                                                      |
| ----------- | ------------------------------ | ---------------------- | -------------------------------------------------------- |
| Stdio flag  | `["--stdio"]` as arg           | `"--stdio"` in env var | Flag must be in process argv                             |
| HTTP path   | `url` path is `http.entryPath` | another path           | FrontMCP serves MCP at `http.entryPath` (`/` by default) |
| Socket URL  | Include `url` field with path  | Only `socketPath`      | HTTP routing needs the URL path even for sockets         |
| npx flag    | `"-y"` to auto-confirm         | Omit `-y`              | Without `-y`, npx prompts and blocks the MCP client      |
| Env secrets | Use `env` in config            | Hardcode in args       | Env vars are not visible in process listings             |

## Troubleshooting

| Problem                                                                    | Cause                                    | Solution                                                                                  |
| -------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| "Connection failed" with stdio                                             | Server crashes on startup                | Check `~/.frontmcp/logs/` for stack traces                                                |
| Garbled protocol in stdio                                                  | Logs leaking to stdout                   | Ensure `--stdio` flag is passed (auto-redirects logs)                                     |
| `ENOENT` for command                                                       | Binary not found                         | Use absolute path or ensure it's in PATH                                                  |
| Codex: `already defines [mcp_servers.<name>] outside the frontmcp markers` | A hand-written table for the same server | Remove that table from `~/.codex/config.toml` (or rename the server), then re-run install |
| `ECONNREFUSED` for HTTP                                                    | Server not running                       | Start server first: `my-server serve -p PORT`                                             |
| Socket not found                                                           | Daemon not started                       | Run `my-server daemon start`                                                              |
| npx timeout                                                                | Package download slow                    | Run `npx -y my-server --stdio` manually first to cache                                    |

## Examples

| Example                                                                                | Level        | Description                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------ |
| [`stdio-npx`](../examples/mcp-client-integration/stdio-npx.md)                         | Basic        | Publish a FrontMCP server to npm and configure MCP clients to use it with npx --stdio.                       |
| [`http-remote`](../examples/mcp-client-integration/http-remote.md)                     | Basic        | Connect an MCP client to a FrontMCP server running as an HTTP server, locally or remotely.                   |
| [`stdio-binary-with-env`](../examples/mcp-client-integration/stdio-binary-with-env.md) | Intermediate | Configure a local FrontMCP CLI binary with environment variables and custom arguments in MCP client configs. |

> See all examples in [`examples/mcp-client-integration/`](../examples/mcp-client-integration/)

## Reference

- **Docs:** <https://frontmcp.dev/reference/deployment/mcp-clients>
- **Related skills:** `build-for-cli`, `deploy-to-node`, `frontmcp-config`
