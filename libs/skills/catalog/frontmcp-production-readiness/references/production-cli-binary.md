---
name: production-cli-binary
description: Checklist for publishing FrontMCP as a one-shot CLI binary with stdin/stdout transport
---

# Production Readiness: CLI Binary (One-Shot Execution)

Checklist for publishing FrontMCP as a one-shot CLI binary — runs a command, processes input, exits. Not a long-running server.

> Run the `common-checklist` first, then use this checklist for binary-specific items.

## Build

- [ ] `frontmcp build --target cli` produces a working binary
- [ ] Binary starts and responds to `--help` within 500ms
- [ ] For npm, built with `--js`: the `bin` field of `package.json` names `dist/cli/<name>-cli.bundle.js`, which has the shebang
- [ ] For npm: `@frontmcp/sdk`, `reflect-metadata` and `@modelcontextprotocol/client` are in `dependencies`

## Startup Performance

- [ ] Cold start time is under 1 second
- [ ] No heavy initialization at module scope (lazy-load dependencies)
- [ ] No network calls during startup (model downloads, API fetches)
- [ ] No async initialization that blocks first output

## stdin/stdout Transport

- [ ] MCP stdio transport works: reads JSON-RPC from stdin, writes to stdout
- [ ] stderr is used for logging (not stdout — that's the MCP channel)
- [ ] EOF on stdin, or the parent process exiting, shuts the server down gracefully and exits 0: built into `runStdio()` (`lifecycle.exitWhenOrphaned`, on by default); no `process.stdin.on('end', () => process.exit())`, which would skip `onShutdown()`
- [ ] Handles broken pipe on stdout gracefully (no crash)

## Exit Behavior

- [ ] Exit code 0 on success
- [ ] Exit code 2 on a usage error (an unknown command or option, bad input, missing args): built into the program
- [ ] Exit code 1 when a tool or the server fails, with `Error: <message>` on stderr: built in too
- [ ] No hanging — process exits promptly after work is done
- [ ] All async operations complete before exit (no dangling promises)

## npm Distribution

- [ ] Package name is available on npm
- [ ] `package.json` has `name`, `version`, `description`, `keywords`, `license`
- [ ] `files` field includes only: `dist/`, `README.md`, `LICENSE`
- [ ] `.npmignore` or `files` excludes: `src/`, `e2e/`, `.env`, `coverage/`
- [ ] `README.md` has: `npm install -g <name>` and usage examples

## Error Messages

- [ ] User errors show helpful messages (not stack traces)
- [ ] `--version` flag works correctly
- [ ] Unknown flags produce a helpful error
- [ ] Missing required arguments show usage hint

## Security

- [ ] No secrets bundled in the binary
- [ ] No secrets logged to stderr
- [ ] No hardcoded paths (use `os.homedir()`, `os.tmpdir()`)
- [ ] No writes to unexpected locations

## Examples

| Example                                                                                                 | Level        | Description                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [`binary-build-config`](../examples/production-cli-binary/binary-build-config.md)                       | Basic        | Shows how to publish a FrontMCP CLI to npm: the package.json `bin` field, the packages it loads, stdio transport, and what the package holds. |
| [`stdio-transport-error-handling`](../examples/production-cli-binary/stdio-transport-error-handling.md) | Intermediate | Shows how to handle stdin/stdout transport correctly, implement proper exit codes, and handle edge cases like EOF and broken pipes.           |

> See all examples in [`examples/production-cli-binary/`](../examples/production-cli-binary/)
