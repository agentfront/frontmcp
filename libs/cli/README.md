<div align="center">

<a href="https://frontmcp.dev">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/agentfront/frontmcp/main/.github/assets/readme/hero.svg">
  <img src="https://raw.githubusercontent.com/agentfront/frontmcp/main/.github/assets/readme/hero.light.svg" alt="FrontMCP - The TypeScript way to build MCP servers" width="100%">
</picture>
</a>

[![NPM](https://img.shields.io/npm/v/frontmcp.svg?style=flat-square&color=16A34A&labelColor=0b1117&label=npm)](https://www.npmjs.com/package/frontmcp)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2024-16A34A?style=flat-square&labelColor=0b1117&logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/github/license/agentfront/frontmcp.svg?style=flat-square&color=16A34A&labelColor=0b1117)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-16A34A?style=flat-square&labelColor=0b1117&logo=discord&logoColor=white)](https://discord.gg/53AHnJnmwR)

**[frontmcp.dev](https://frontmcp.dev)** &nbsp;&middot;&nbsp; **[Learn](https://frontmcp.dev/learn)** &nbsp;&middot;&nbsp; **[Reference](https://frontmcp.dev/reference)** &nbsp;&middot;&nbsp; **[Examples](https://frontmcp.dev/examples)** &nbsp;&middot;&nbsp; **[Playground](https://frontmcp.dev/playground)** &nbsp;&middot;&nbsp; **[Compare](https://frontmcp.dev/compare)** &nbsp;&middot;&nbsp; **[Blog](https://frontmcp.dev/blog)**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/agentfront/frontmcp/main/.github/assets/readme/terminal.svg">
  <img src="https://raw.githubusercontent.com/agentfront/frontmcp/main/.github/assets/readme/terminal.light.svg" alt="npx frontmcp create my-app, then cd my-app &amp;&amp; npm install and npm run dev: an MCP server running on localhost:3000" width="760">
</picture>

</div>

# frontmcp

The FrontMCP command-line tool. It creates a project, runs it with hot reload, tests it, and builds it for Node, a
single executable, Vercel, AWS Lambda, Cloudflare Workers or an MCP Bundle (`.mcpb`). It also runs servers in the
background, installs MCP apps, and installs FrontMCP's skills for coding agents.

[FrontMCP](https://frontmcp.dev) is a TypeScript framework for building
[Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers: you write tools, resources and prompts as
decorated classes with [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk), and this package is the tooling
around them.

## Quick start

```bash
npx frontmcp create my-app
cd my-app
npm install
npm run dev
```

`create` asks for a deployment target, a Redis setup and CI workflows (`--yes` takes the defaults), and doesn't install
packages. `npm run dev` runs `frontmcp dev`, and the server answers at `http://localhost:3000/mcp`. Point the
[MCP Inspector](https://frontmcp.dev/reference/cli#frontmcp-inspector) (`npm run inspect`) or any MCP client at it,
then follow [Learn](https://frontmcp.dev/learn) on frontmcp.dev.

## Install

```bash
npm install -D frontmcp   # in a project (frontmcp create adds it for you)
npm install -g frontmcp   # or globally
npx frontmcp <command>    # or without installing
```

Requires Node.js 24 or later. To add FrontMCP to a project you already have, see
[Installation](https://frontmcp.dev/learn/installation#adding-frontmcp-to-an-existing-project).

## Commands

### Development

| Command                            | Description                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `frontmcp create [name]`           | Scaffold a new FrontMCP project (interactive when `name` is omitted)                                         |
| `frontmcp init`                    | Create or fix a `tsconfig.json` with the decorator settings FrontMCP needs                                   |
| `frontmcp doctor`                  | Check the Node and npm versions and the `tsconfig.json`                                                      |
| `frontmcp upgrade`                 | Move every FrontMCP package to one version and apply the automatic fixes for its breaking changes            |
| `frontmcp dev`                     | Run the server with hot reload (`tsx --watch`) and a type check in the background                            |
| `frontmcp dev --stdio`             | Run `dev` as a stdio bridge, for an MCP client that starts the server itself                                 |
| `frontmcp build`                   | Build every deployment in `frontmcp.config`, or the `node` target without a config                           |
| `frontmcp build --target <target>` | Build one target: `node`, `cli`, `sdk`, `browser`, `vercel`, `lambda`, `cloudflare`, `distributed` or `mcpb` |
| `frontmcp test [patterns...]`      | Run E2E tests with an injected Jest configuration                                                            |
| `frontmcp check`                   | Run publishing checks on the server; exits 1 on a failure (`--fail-on warning`, `--json` for CI)             |
| `frontmcp eval <file>`             | Run an eval suite with a model (`--provider`, `--model`); exits 1 under `--min-pass-rate`                    |
| `frontmcp inspector`               | Launch the MCP Inspector                                                                                     |

`frontmcp upgrade` moves every `@frontmcp/*` package and `frontmcp` in the project's `package.json` files (workspaces
included) to one version: `--to <version>`, or the npm `latest` tag. It then applies the automatic fixes of the
breaking changes released in between (the edits it can make in your code for an entry), runs the install of the
project's package manager, and lists the other changes to read and make by hand, each with a link to its entry in
[`BREAKING_CHANGES.v1.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v1.md) (`BC-` ids) or
[`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md) (`BC2-` ids).
`--dry-run` prints all of it and changes nothing. A move from 1.x to 2.x applies the fixes of the 1.x releases it
crosses first, then those of 2.0. A project already on 2.0.0 or later gets none of the 2.0.0 fixes again; one on a
2.0.0 pre-release gets them all, and each fix leaves code it already changed as it is. A CLI knows the breaking
changes up to its own version, so one older than the target changes nothing and prints the command that runs the
target's CLI (`npx frontmcp@<version> upgrade --to <version>`). `--guide` prints the upgrade guide the CLI ships,
[`UPGRADE_GUIDE.v2.md`](https://github.com/agentfront/frontmcp/blob/main/UPGRADE_GUIDE.v2.md), written for you or a
coding agent: `npx frontmcp@2 upgrade --guide > UPGRADE_GUIDE.md`.
The changes planned for 2.0 are in
[`BREAKING_CHANGES.v2.md`](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md). 1.x keeps its
behaviour; each entry names the one-time notice that points to it, if any, and the option that switches early.

### Process Manager

| Command                            | Description                                                  |
| ---------------------------------- | ------------------------------------------------------------ |
| `frontmcp start <name>`            | Start a named MCP server with supervisor                     |
| `frontmcp stop <name>`             | Stop a managed server (graceful by default)                  |
| `frontmcp restart <name>`          | Restart a managed server                                     |
| `frontmcp status [name]`           | Show process status (detail if name given, table if omitted) |
| `frontmcp list`                    | List all managed processes                                   |
| `frontmcp logs <name>`             | Tail log output for a managed server                         |
| `frontmcp socket <entry>`          | Serve a local MCP server on a Unix socket                    |
| `frontmcp service <action> [name]` | Install/uninstall systemd/launchd service                    |

### Package Manager

| Command                     | Description                                     |
| --------------------------- | ----------------------------------------------- |
| `frontmcp install <source>` | Install an MCP app from npm, local path, or git |
| `frontmcp uninstall <name>` | Remove an installed MCP app                     |
| `frontmcp configure <name>` | Re-run setup questionnaire for an installed app |

### Skills

Skills teach a coding agent, such as Claude Code or Codex, how to build with FrontMCP. The catalog ships in
[`@frontmcp/skills`](https://www.npmjs.com/package/@frontmcp/skills).

| Command                                         | Description                                                                                                                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frontmcp skills search <query>`                | Search the catalog                                                                                                                                                                     |
| `frontmcp skills list`                          | List the skills in the catalog                                                                                                                                                         |
| `frontmcp skills install [name]`                | Install skills into `.claude/skills` or `.codex/skills` (`--all`, `--tag`, `--category`)                                                                                               |
| `frontmcp skills read <nameOrPath> [reference]` | Print a skill, one of its references, or a file in its folder                                                                                                                          |
| `frontmcp skills export`                        | Turn a catalog skill into a Cursor, Windsurf or Copilot rule file; with `--from-entry`, write the server's own skills to agent or plugin skills folders (`--provider`, `--skills-dir`) |
| `frontmcp skills publish <name>`                | Publish a skill to Smithery or Glama                                                                                                                                                   |

### MCP Clients

| Command                              | Description                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `frontmcp eject-mcp-config <client>` | Print an MCP config snippet for `claude-code`, `claude-desktop`, `cursor`, `windsurf` or `vscode` |
| `frontmcp plugin install`            | Install this server as a Claude Code plugin (`--claude`) or a Codex MCP server (`--codex`)        |
| `frontmcp plugin status`             | Show what `plugin install` installed, per provider                                                |
| `frontmcp plugin uninstall`          | Remove what `plugin install` wrote                                                                |

### MCP Bundles (MCPB)

| Command                         | Description                                                            |
| ------------------------------- | ---------------------------------------------------------------------- |
| `frontmcp build --target mcpb`  | Package the server into a `.mcpb` archive (MCPB v0.3 spec)             |
| `frontmcp mcpb validate <path>` | Verify an existing `.mcpb` archive against the MCPB v0.3 specification |

### MCP Registry

Publish the server to the [MCP Registry](https://registry.modelcontextprotocol.io). The CLI speaks the Registry's API
itself: no `mcp-publisher` binary is needed.

| Command                               | Description                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `frontmcp registry keygen`            | Create the Ed25519 key that proves your domain; print `MCP_REGISTRY_PUBLIC_KEY` and the DNS record             |
| `frontmcp registry publish --dry-run` | Build `server.json`, validate it, and print it alone on stdout (diagnostics go to stderr)                      |
| `frontmcp registry publish`           | Validate, log in (HTTP proof by default), and publish this version                                             |
| `frontmcp registry status <status>`   | Mark one version (`--server-version`) or every version (`--all-versions`) `active`, `deprecated`, or `deleted` |

`server.json` comes from `@FrontMcp({ info, registry })` (name, description, title, version, website, icons),
`package.json` (description and repository fallbacks, the npm package), and the `registry` block of
`frontmcp.config`:

```ts
export default defineConfig({
  name: 'weather',
  deployments: [{ target: 'node' }],
  registry: {
    url: 'https://mcp.example.com/mcp', // remotes[0]; --url overrides it
    packages: ['npm'], // list package.json's name and version; needs "mcpName" in package.json
    registryUrl: 'https://staging.registry.modelcontextprotocol.io', // --registry overrides it
  },
});
```

## Options Reference

### General

| Flag                  | Description                                                               |
| --------------------- | ------------------------------------------------------------------------- |
| `-V, --version`       | Print version                                                             |
| `-h, --help`          | Print help                                                                |
| `-c, --config <path>` | Use this `frontmcp.config` file instead of searching for one              |
| `--list-commands`     | List every command, built-in and [project-defined][docs-project-commands] |

### Dev

| Flag                        | Description                                                    | Default             |
| --------------------------- | -------------------------------------------------------------- | ------------------- |
| `-e, --entry <path>`        | Entry file path                                                | auto-detected       |
| `-p, --port <port>`         | Port to listen on                                              | `3000`              |
| `--auto-port`               | If the port is busy, use the next free one                     | `false`             |
| `--show-conflict`           | When the port is busy, print the process holding it            | `false`             |
| `--stdio`                   | Run as a stdio bridge for an MCP client                        | `false`             |
| `--serve`                   | With `--stdio`, talk to the server over a pipe instead of HTTP | `false`             |
| `--log-file <path>`         | Bridge log file                                                | `.frontmcp/dev.log` |
| `--buffer-size <n>`         | Requests held while the server reloads                         | `8`                 |
| `--reload-deadline-ms <ms>` | How long to wait for a reload                                  | `30000`             |

### Build

| Flag                    | Description                                                                        | Default       |
| ----------------------- | ---------------------------------------------------------------------------------- | ------------- |
| `-t, --target <target>` | One target (see [Commands](#development)); without it, every configured deployment | —             |
| `-o, --out-dir <dir>`   | Output directory; each target writes to `<dir>/<target>/`                          | `dist`        |
| `-e, --entry <path>`    | Entry file path                                                                    | auto-detected |
| `--js`                  | `cli` target: a JavaScript bundle instead of a single executable                   | `false`       |
| `--sea`                 | `mcpb` target: add a single-executable binary for this platform                    | `false`       |
| `--merge-from <dir>`    | `mcpb` target: add single-executable binaries built on other platforms             | —             |
| `--icon <path>`         | `mcpb` target: the icon to put in the archive                                      | —             |
| `--no-deterministic`    | `mcpb` target: don't make the archive reproducible                                 | —             |
| `--stage-only`          | `mcpb` target: keep the staging folder and skip the zip                            | `false`       |
| `--no-clean`            | Keep what's already in the output folder                                           | —             |

### Start

| Flag                  | Description                   | Default |
| --------------------- | ----------------------------- | ------- |
| `-e, --entry <path>`  | Entry file for the server     | —       |
| `-p, --port <N>`      | Port number                   | —       |
| `-s, --socket <path>` | Unix socket path              | —       |
| `--db <path>`         | SQLite database path          | —       |
| `--max-restarts <N>`  | Maximum auto-restart attempts | `5`     |

### Stop

| Flag          | Description                             |
| ------------- | --------------------------------------- |
| `-f, --force` | Force kill (SIGKILL instead of SIGTERM) |

### Logs

| Flag              | Description                        | Default |
| ----------------- | ---------------------------------- | ------- |
| `-F, --follow`    | Follow log output (like `tail -f`) | `false` |
| `-n, --lines <N>` | Number of lines to show            | `50`    |

### Socket

| Flag                  | Description                                 | Default                          |
| --------------------- | ------------------------------------------- | -------------------------------- |
| `-s, --socket <path>` | Unix socket path                            | `~/.frontmcp/sockets/{app}.sock` |
| `--db <path>`         | SQLite database path for persistence        | —                                |
| `-b, --background`    | Run as background daemon (detached process) | `false`                          |

### Install

| Flag               | Description                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `--registry <url>` | npm registry URL for private packages                                                            |
| `-y, --yes`        | Silent mode (use defaults, skip questionnaire, confirm native addons, builds and local packages) |
| `-p, --port <N>`   | Override default port                                                                            |

The manifest's `dependencies.nativeAddons` must be registry packages (`name` or `name@range`). In a terminal,
`frontmcp install` lists the ones other than `better-sqlite3`, which run their install scripts, and asks before
installing them. Without a terminal (CI, scripts) it skips them unless `--yes` is passed, and prints the
`npm install -- …` command that adds them later; CI that installs an app with such addons passes `--yes`. A skipped
addon that another installed package depends on is installed with it: the notice names the package that needs it.
`--confirm-addons`, which turned this on in 1.15, is still accepted, has no effect, and prints a notice.

The runtime packages installed next to the bundle (`@frontmcp/sdk`, `reflect-metadata`, and the optional SDK peers and
`better-sqlite3` the app's `package.json` lists) take the range the app declares when it is a registry range or tag.
Any other range (a URL, a tarball, a git repository, an `npm:` alias or a path) is replaced by the default range, with a
notice. A `file:` range is kept only when the source is a local path and the target is inside it.

The manifest's `bundle` is a `.js`, `.mjs` or `.cjs` file, such as the `<name>.bundle.js` that `frontmcp build` writes.
Each part of its path starts with a letter, a digit or `_` and has only those, `.` and `-`. `bundle` and `name` can't be
a file npm reads in its project folder: `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`,
`.npmrc`, `.npm-extension.cjs`, `.npm-extension.mjs`, `binding.gyp` or `node_modules`. npm installs the runtime packages
in `~/.frontmcp/apps/<name>` before the package's files are copied there. When that folder has an `npm-shrinkwrap.json`,
`yarn.lock`, `.npm-extension.cjs` or `.npm-extension.mjs`, which no install writes, the install stops and names the
file: remove it and install again. When it has an `.npmrc`, whose settings npm reads, the install names the file and
goes on.

`frontmcp install` asks before it runs code that comes with the package. A package with no prebuilt manifest is built
where it was fetched: `npm install` and `frontmcp build --target node` run in it, which run its install scripts and its
`frontmcp.config`. Runtime packages that a local app's `package.json` installs from its own folders (`file:`) run their
install scripts. In a terminal it asks first, with No as the default: a declined build stops the install before anything
is written, and a declined local package is installed with the default range, or stops the install when the app needs it
at runtime. Without a terminal it stops unless `--yes` is passed; to install from sources in CI without `--yes`, run
`frontmcp build --target node` in the app first and install the result.

The source is fetched without running its code. `npm pack --ignore-scripts` fetches registry packages and tarballs; an
`owner/repo` source, which npm resolves as a GitHub repository, is cloned with git as `github:owner/repo`, as are git
URLs. Sources npm reads as another git host, a git ref, a directory or an alias to one of them (`gitlab:owner/repo`,
`owner/repo#ref`, `name@git+…`, `file:dir`) are refused: use `github:owner/repo`, a git URL or a local path.

### Create

| Flag                 | Description                                                  | Default       |
| -------------------- | ------------------------------------------------------------ | ------------- |
| `-y, --yes`          | Use defaults (non-interactive mode)                          | `false`       |
| `--target <target>`  | Deployment target: `node`, `vercel`, `lambda`, `cloudflare`  | `node`        |
| `--redis <setup>`    | Redis setup: `docker`, `existing`, `none` (node target only) | `docker`      |
| `--pm <pm>`          | Package manager: `npm`, `yarn`, `pnpm`                       | detected      |
| `--cicd / --no-cicd` | Enable/disable GitHub Actions CI/CD                          | `true`        |
| `--nx`               | Scaffold an Nx monorepo instead of standalone project        | `false`       |
| `--skills <bundle>`  | Skills to install: `recommended`, `minimal`, `full`, `none`  | `recommended` |

### Test

| Flag                 | Description                                  | Default |
| -------------------- | -------------------------------------------- | ------- |
| `-i, --runInBand`    | Run tests sequentially (recommended for E2E) | `false` |
| `-w, --watch`        | Run tests in watch mode                      | `false` |
| `-v, --verbose`      | Show verbose test output                     | `false` |
| `-t, --timeout <ms>` | Set test timeout                             | `60000` |
| `--no-env`           | Don't load `.env` or `.env.local`            | —       |
| `-c, --coverage`     | Collect test coverage                        | `false` |

### Registry

| Flag                         | Commands        | Description                                                                                                      |
| ---------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `-o, --out <file>`           | keygen          | Key file (default `~/.frontmcp/keys/mcp-registry.key`, written with mode 0600)                                   |
| `--force`                    | keygen          | Replace an existing key file                                                                                     |
| `--auth <method>`            | publish, status | `http` (default), `dns`, or `github-oidc` (GitHub Actions, `io.github.*` names)                                  |
| `--domain <domain>`          | publish, status | Domain that serves the proof (default: the name's namespace reversed)                                            |
| `--key-file <path>`          | publish, status | Private key, hex seed or PEM (default: env `MCP_REGISTRY_PRIVATE_KEY`, else `~/.frontmcp/keys/mcp-registry.key`) |
| `--registry <url>`           | publish, status | Registry base URL, HTTPS or `http://localhost` (default: `registry.registryUrl`, else the official Registry)     |
| `-e, --entry <path>`         | publish, status | Entry file with the `@FrontMcp()` class                                                                          |
| `--file <path>`              | publish         | Publish this `server.json` as is                                                                                 |
| `--url <url>`                | publish         | Streamable HTTP URL of the deployed server (`remotes[0]`)                                                        |
| `--dry-run`                  | publish         | Print `server.json` on stdout and the validation result on stderr; don't log in or publish                       |
| `--server-version <version>` | status          | The version to change                                                                                            |
| `--all-versions`             | status          | Change every version (one of the two is required)                                                                |
| `--message <text>`           | status          | Reason shown with `deprecated` or `deleted` (at most 500 characters)                                             |
| `--name <name>`              | status          | Server name (default: `registry.name` in `@FrontMcp()`)                                                          |

## Examples

### Project Scaffolding

```bash
npx frontmcp create                           # Interactive mode
npx frontmcp create my-mcp --yes              # Use defaults
npx frontmcp create my-mcp --target vercel    # Vercel deployment
npx frontmcp create my-mcp --nx --pm yarn     # Nx monorepo with yarn
```

### Development Workflow

```bash
frontmcp dev                        # Start dev server with hot reload
frontmcp build --out-dir build      # Production build
frontmcp test --runInBand           # Run E2E tests sequentially
frontmcp doctor                     # Verify environment setup
frontmcp inspector                  # Launch MCP Inspector UI
```

### Executable Builds

```bash
frontmcp build --target node        # Bundle plus a runner script; run it where node_modules is
frontmcp build --target cli         # Single executable with a subcommand per tool
frontmcp build --target cli --js    # The same CLI as a JavaScript bundle
```

### MCP Bundles (`.mcpb`)

The `mcpb` target produces a ZIP archive that can be loaded directly into Claude
Desktop (and other MCPB-aware clients) without any install step — the host app
extracts the archive and starts the server via stdio.

```bash
frontmcp build --target mcpb                         # basic node bundle
frontmcp build --target mcpb --sea                   # include a SEA binary for this OS/arch
frontmcp build --target mcpb --merge-from ./ci-bins  # merge pre-built cross-platform binaries
frontmcp build --target mcpb --stage-only            # leave the staging directory for inspection
frontmcp mcpb validate dist/mcpb/myapp-1.0.0.mcpb    # verify an archive
```

`frontmcp.config`:

```ts
import { defineConfig } from 'frontmcp';

export default defineConfig({
  name: 'my-server',
  version: '1.2.3',
  deployments: [
    {
      target: 'mcpb',
      displayName: 'My Server',
      author: { name: 'Acme', email: 'hello@acme.dev' },
      license: 'Apache-2.0',
      homepage: 'https://acme.dev/my-server',
      repository: 'https://github.com/acme/my-server',
      icon: 'assets/icon.png',
      compatibility: {
        claude_desktop: '>=1.0.0',
        platforms: ['darwin', 'linux', 'win32'],
        runtimes: { node: '>=24.0.0' },
      },
      sea: { enabled: true },
    },
  ],
});
```

Fields not declared in the deployment fall back to the project `package.json`
(name, version, description, author, license, homepage, repository, keywords).
Every `userConfig` entry, and every top-level `setup.steps` question, becomes
an MCPB `user_config` entry that reaches the server as an environment variable
through `${user_config.KEY}` substitution in `mcp_config.env`. The variable is
the entry's `env` (or the step's `env`), else the key in UPPER_SNAKE_CASE
(`deskApiKey` → `DESK_API_KEY`). The deployment's `env` is merged in too, and a
user's answer wins over it. Conditional visibility / branching steps
(`showWhen`, `next`) have no MCPB equivalent — the generator logs a warning
and renders them unconditionally.

Cross-platform SEA binaries require a CI matrix build (Node SEA only builds
for the host OS/arch in a single pass). Use `--merge-from <dir>` to assemble
pre-built binaries organized as `{mergeFromDir}/{platform}/{appName}[.exe]`.

### Generated CLI Features

`frontmcp build --target cli` turns the server into a command-line program, `dist/cli/<name>`, whose commands come
from the server's tools, resources, prompts and resource templates. Without `--js` it's a single executable that
runs without `node_modules`. Its `--help` groups the commands:

**Tool subcommands** — each MCP tool becomes a kebab-case subcommand with flags generated from its input schema:

```bash
./myapp search-users --query "alice" --limit 10
./myapp send-email --to "bob@example.com" --body '{"html": true}'
```

An object field takes a JSON string; an array field takes the flag once per value (`--tags a --tags b`).
A yes/no field takes `--late`, or `--no-late` for no. A flag that is left out is not sent, so the tool's default applies.
A tool's error goes to stderr with exit code 1; with `--output json` the result stays on stdout.

**Resources & Prompts:**

```bash
./myapp resource list                          # List available resources
./myapp resource read "file://config.json"     # Read a resource by URI
./myapp template list                          # List resource templates
./myapp template user-profile --user-id 42     # Read a template with parameters
./myapp prompt list                            # List available prompts
./myapp prompt get greeting --name "Alice"     # Render a prompt with arguments
```

**Auth & Sessions** (only with `cli.authRequired: true`):

```bash
./myapp login --server https://auth.example.com   # OAuth PKCE login
./myapp logout --all                               # Clear all stored credentials
./myapp sessions list                              # List saved sessions
./myapp sessions switch production                 # Switch active session
./myapp connect --token <TOKEN>                    # Connect with a bearer token
```

**Subscriptions:**

```bash
./myapp subscribe resource "file://config.json"   # Stream resource updates
./myapp subscribe notification "db/changed"        # Stream named notifications
```

**System:**

```bash
./myapp serve --port 3000         # Start the MCP server over HTTP
./myapp serve --stdio             # Start the MCP server over stdio
./myapp daemon start              # Start as background daemon
./myapp daemon stop               # Stop the daemon
./myapp daemon status             # Show daemon status
./myapp daemon logs               # Tail daemon logs
./myapp doctor                    # Check runtime dependencies
./myapp install                   # Install to ~/.frontmcp/ (or, with -p, as an IDE plugin)
./myapp uninstall                 # Remove what install added
```

An unknown command exits 2 with `error: unknown command '<name>'`, and `(Did you mean <command>?)` when one is close. A failed call prints `Error: <message>` on stderr, without the `MCP error <code>:` prefix, and exits 1.

A server with skills also gets `skills list`, `skills search`, `skills read` and `skills load`; `skills read` and `skills load` exit 1 when a skill is not found.

**Skilled OpenAPI:** on a server that uses the Skilled OpenAPI plugin, the bundle's skills are tools, and the `skills` commands run the plugin's tools instead: `skills search`, `skills load`, `skills execute`, `skills run`, `skills read` and `skills list`. On a server whose only tools are the plugin's, the same commands are also top-level, and the plugin's tools are never plain tool commands:

```bash
./myapp search_skill "refund an invoice" --limit 5     # Skills, with their scores
./myapp load_skill invoices                            # Instructions, and a ready execute line per action
./myapp execute getInvoice --input '{"id":"INV-1001"}' # One action (--input -, or --input-file f.json)
./myapp run_workflow --file refund.js                  # A script (as an argument, --file, or - for stdin)
```

They answer to `search-skill`, `load-skill`, `execute_action` and `run-workflow` too. `--output json` prints the tool's structured content. They exit 1 when the tool fails or a skill is not found, and 2 for a usage error, with the error on stderr. With `execute_action` in `cli.excludeTools`, `load_skill` prints each action as a one-call `run_workflow` script instead of an `execute` line.

**Teaching a coding agent the skills:** `install -p claude` writes a Claude Code plugin and `install -p codex` writes the skills to `.codex/skills/<bin>/` (`~/.codex/skills/<bin>/` with `--scope user`), beside the Codex MCP entry. Each gets the two kinds of skill, kept apart:

- the server's own `@Skill`s, from the metadata the build recorded;
- the Skilled OpenAPI bundle's skills, read from the running server (in-process or the daemon) as the logged-in caller, so only the skills and actions that caller may use are written. Each `SKILL.md` has the skill's instructions, each action with a ready `./myapp execute <actionId> --input '<json>'` line, and how to chain actions with `run_workflow`. Its frontmatter `metadata` names the bundle version it was generated for. A skill named `Guarded action` goes in `skills/guarded-action/`, and a folder already taken gets `-2`, `-3` and so on.

```bash
./myapp install -p claude                   # Both kinds of skill, the prompts, and the MCP server
./myapp install -p claude --dry-run         # What it would write, by kind
./myapp install --status                    # What is installed, by kind, and the bundle version
./myapp install --refresh-skills            # After a new bundle: rewrite only the bundle skills
```

`--refresh-skills` rewrites the bundle skills of each install it finds (or of the `-p` providers), removes the folder of a skill the bundle no longer has, and leaves the shipped skills, the commands and the MCP entry as they are. With `cli.authRequired`, run `login` first: install and refresh read the bundle skills as that caller. Up to 1.11.0 install wrote a copy of the bundle skills made at build time, with no actions, and stopped on a skill name with a space.

**Questions from the server:** a tool's `this.elicit()` question, such as the confirmation of a destructive action, is asked in the terminal (`y/N`), in-process and through the daemon. `--yes` answers yes without asking; with no terminal and no `--yes`, the CLI declines.

**Daemon:** while `daemon start`'s server runs, every command goes to it over its Unix socket (at the server's `http.entryPath`) instead of starting the server in-process. A daemon that does not answer is reported on stderr, and the command runs in-process.

**Global options:** `--output <text|json>` sets the output format (the default comes from `cli.outputDefault`);
`--yes` answers the server's yes/no questions with yes; `--verbose` and `--log-dir <path>` control logging.

**Tool name conflict resolution:** if a tool name collides with a built-in command (e.g., `login`, `serve`), the tool subcommand is automatically suffixed with `-tool` (e.g., `login-tool`).

**Auth token injection:** when `cli.authRequired` is `true` in config, the active session's stored token is sent with every tool/resource/prompt call, and those commands refuse to run (exit 1) until `login` or `connect --token` has stored one. The server verifies the token as an HTTP Bearer token, per its `auth` mode, so its claims are the caller that `authorities` rules see, and a token it rejects fails the command.

### `frontmcp.config` — `cli` deployment options

The `cli` block of a `cli` deployment controls the generated program:

```ts
import { defineConfig } from 'frontmcp';

export default defineConfig({
  name: 'myapp',
  version: '1.0.0',
  deployments: [
    {
      target: 'cli',
      cli: {
        description: 'My MCP CLI', // the line under "Usage:" in --help
        outputDefault: 'text', // 'text' | 'json'
        authRequired: false, // true adds login/logout/sessions/connect
        excludeTools: [], // tool names to leave out
        oauth: {
          serverUrl: 'https://auth.example.com',
          clientId: 'my-app',
          defaultScope: 'read write',
          portRange: [17830, 17850], // local callback port range
          // nativeSignIn: true, // sign in with @frontmcp/auth/native: metadata discovery, resource, token refresh
          // issuer: 'https://idp.example.com', // with nativeSignIn; defaults to serverUrl
          // resource: 'https://mcp.example.com/mcp', // with nativeSignIn (RFC 8707)
        },
      },
    },
  ],
});
```

### Process Management

```bash
frontmcp start my-app --entry ./src/main.ts --port 3005
frontmcp status                     # Table of all processes
frontmcp status my-app              # Detail for one process
frontmcp logs my-app --follow       # Tail logs
frontmcp restart my-app
frontmcp stop my-app
frontmcp stop my-app --force        # SIGKILL
frontmcp service install my-app     # Install systemd/launchd service
frontmcp service uninstall my-app
```

### Package Management

```bash
frontmcp install @company/my-mcp --registry https://npm.company.com
frontmcp install ./my-local-app     # Install from local path
frontmcp install github:user/repo   # Install from git
frontmcp configure my-app           # Re-run setup questionnaire
frontmcp uninstall my-app
```

### Unix Socket

```bash
frontmcp socket ./src/main.ts --socket /tmp/my-app.sock
frontmcp socket ./src/main.ts --background --db ./data.db
```

### Skills

```bash
frontmcp skills search "openapi"                # Find skills in the catalog
frontmcp skills install frontmcp-development    # Install one skill for Claude Code
frontmcp skills install --all --provider codex  # Install every skill for Codex
```

## Docs

| Topic                   | Link                                           |
| ----------------------- | ---------------------------------------------- |
| Installation & setup    | [Installation][docs-install]                   |
| CLI reference           | [CLI Reference][docs-cli-ref]                  |
| Local development       | [Local Dev Server][docs-dev]                   |
| Build targets           | [Build targets][docs-targets]                  |
| Production builds       | [Production Build][docs-production]            |
| `frontmcp.config`       | [Config files][docs-config]                    |
| Connecting a client     | [MCP clients][docs-clients]                    |
| Skills                  | [Skills commands][docs-skills]                 |
| Custom commands         | [Project commands][docs-project-commands]      |
| Choosing a framework    | [Compared with other frameworks][docs-compare] |
| Guides and measurements | [Blog][docs-blog]                              |

## Related Packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk) — the framework you write the server with
- [`@frontmcp/testing`](https://www.npmjs.com/package/@frontmcp/testing) — the test framework `frontmcp test` runs
- [`@frontmcp/skills`](https://www.npmjs.com/package/@frontmcp/skills) — the catalog behind `frontmcp skills`
- [`@frontmcp/nx`](https://www.npmjs.com/package/@frontmcp/nx) — Nx generators and executors that run these commands

---

## Contributing

Source: [`libs/cli`](https://github.com/agentfront/frontmcp/tree/main/libs/cli). Issues and pull requests are welcome;
see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

### Architecture

```text
libs/cli/src/
├── core/               # CLI entry, program factory, args, help, bridge
│   ├── cli.ts          # Entry point (bin)
│   ├── program.ts      # Commander program factory
│   ├── bridge.ts       # Commander options → ParsedArgs adapter
│   ├── args.ts         # ParsedArgs type definitions
│   └── help.ts         # Custom grouped help formatter
├── commands/
│   ├── build/          # build: node, cli, sdk, browser, adapter and mcpb targets
│   │   └── exec/
│   │       ├── cli-runtime/            # Generated CLI runtime modules
│   │       │   ├── generate-cli-entry.ts   # Code-gen for Commander CLI entry
│   │       │   ├── oauth-helper.ts         # OAuth PKCE login/logout helpers
│   │       │   ├── output-formatter.ts     # Text/JSON output formatting
│   │       │   ├── credential-store.ts     # Token persistence
│   │       │   ├── session-manager.ts      # Multi-session management
│   │       │   ├── schema-extractor.ts     # MCP schema → CLI metadata
│   │       │   ├── schema-to-commander.ts  # Schema → Commander options
│   │       │   ├── cli-bundler.ts          # esbuild bundling for CLI
│   │       │   └── index.ts               # Barrel exports
│   │       ├── config.ts               # frontmcp.config.js loader
│   │       ├── manifest.ts             # Build manifest generation
│   │       └── index.ts                # Exec build orchestrator
│   ├── dev/            # dev, test, init, doctor, inspector
│   ├── eject/          # eject-mcp-config
│   ├── install/        # plugin install, uninstall, status
│   ├── mcpb/           # mcpb validate
│   ├── skills/         # skills search, list, install, read, export, publish
│   ├── pm/             # start, stop, restart, status, list, logs, service, socket
│   ├── package/        # install, uninstall, configure
│   ├── registry/       # registry keygen, publish, status (MCP Registry)
│   └── scaffold/       # create
├── shared/             # env loading, fs utils, prompts
└── index.ts            # Public API exports
```

Each command group has a `register.ts` that defines commands, flags, and descriptions using the Commander API. The `bridge.ts` module converts Commander's parsed options into the `ParsedArgs` shape used by handlers.

### Adding a New Command

1. Create the handler in the appropriate `commands/<group>/` directory
2. Add registration in `commands/<group>/register.ts`:
   ```typescript
   program
     .command('my-command')
     .description('What it does')
     .option('-f, --flag <value>', 'Description')
     .action(async (options) => {
       const { runMyCommand } = await import('./my-command.js');
       await runMyCommand(toParsedArgs('my-command', [], options));
     });
   ```
3. The bridge in `core/bridge.ts` maps Commander options to `ParsedArgs` — add any new flags there
4. Add the command name to the appropriate group in `core/help.ts`

### Testing

```bash
nx test cli              # Unit tests
nx run cli:test:e2e      # E2E tests
```

### Build

```bash
nx build cli
```

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).

<!-- links -->

[docs-install]: https://frontmcp.dev/learn/installation
[docs-cli-ref]: https://frontmcp.dev/reference/cli
[docs-dev]: https://frontmcp.dev/reference/cli#frontmcp-dev
[docs-targets]: https://frontmcp.dev/reference/cli#the-targets
[docs-production]: https://frontmcp.dev/reference/deployment/production-build
[docs-config]: https://frontmcp.dev/reference/server/config-files
[docs-clients]: https://frontmcp.dev/reference/deployment/mcp-clients
[docs-skills]: https://frontmcp.dev/reference/cli#skills
[docs-project-commands]: https://frontmcp.dev/reference/cli#project-commands
[docs-compare]: https://frontmcp.dev/compare
[docs-blog]: https://frontmcp.dev/blog
