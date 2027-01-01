---
name: files
description: The MCP files extension (experimental) - take files in a tool with fileInput() and this.files.get(), inline or uploaded out of band in two calls, and return files with this.files.offer(); the files option, limits, storage and tests.
---

# Files: Tools That Take and Return Files

A tool can take a user's file (a PDF to save, a CSV to import) and return a file (an export). FrontMCP implements
the MCP extension **File Uploads and Downloads** (`io.modelcontextprotocol/files`, protocol 2026-07-28 and later). The
extension is an experimental draft: expect breaking changes, and pin your FrontMCP version.

The bytes never pass through the model. A small file travels inline in the call (`data`, base64). A larger one goes
out of band in two calls: the first call carries the file's metadata, the server answers `upload_required` with an
upload target, the client sends the bytes there, and then sends the same call again with the `requestState` it got.
FrontMCP runs the whole exchange; your tool sees only checked bytes.

## When to Use This Skill

### Must Use

- A tool takes a user's file, or returns one for the user to download

### Recommended

- You replace a base64 string argument with a real file argument, for files larger than a few kilobytes

### Skip When

- The tool returns a small image or text: return it in `content` (see `output-schema.md`)
- The data comes from a URL the server can fetch itself: take the URL as a string

> **Decision:** Use `fileInput()` when the user, not the server, has the file.

## Steps

### 1. Turn the extension on

```typescript
@FrontMcp({
  info: { name: 'docs', version: '1.0.0' },
  apps: [DocsApp],
  files: true, // or { maxInlineBytes, maxFileBytes, maxFiles, uploadTtl, downloadTtl, storage, toolsList }
})
export default class Server {}
```

| Option           | Default                   | Meaning                                                                                          |
| ---------------- | ------------------------- | ------------------------------------------------------------------------------------------------ |
| `upload`         | `true` on a server        | Take files out of band. Off in the browser, and over stdio with the built-in storage             |
| `download`       | `true` on a server        | Offer files for download in results                                                              |
| `maxInlineBytes` | `1048576` (1 MiB)         | The largest total of inline files in one call; `0` takes no inline files                         |
| `maxFileBytes`   | `104857600` (100 MiB)     | The largest file, however it travels; a tool's `maxSize` can only lower it                       |
| `maxFiles`       | `10`                      | The most file arguments in one call                                                              |
| `uploadTtl`      | `3600` (seconds)          | How long an upload's `requestState`, targets and staged bytes live; twice that for several files |
| `downloadTtl`    | `3600` (seconds)          | How long a download target works                                                                 |
| `storage`        | `new MemoryFileStorage()` | Where bytes wait between the two calls, and where downloads are served from                      |
| `toolsList`      | `'show'`                  | `'hide'` lists tools with file arguments only to requests that declare the extension             |

`server/discover` then advertises `{ "upload": {}, "maxInlineBytes": 1048576 }` under
`capabilities.extensions["io.modelcontextprotocol/files"]`.

### 2. Declare a file argument

```typescript
import { fileInput, Tool, ToolContext, z, type FileInput } from '@frontmcp/sdk';

@Tool({
  name: 'save_to_folder',
  description: 'Saves a PDF of up to 50 MiB to a folder',
  inputSchema: {
    folderId: z.string(),
    file: fileInput({ accept: ['application/pdf'], maxSize: 50 * 1024 * 1024, description: 'A PDF of up to 50 MiB' }),
  },
  annotations: { title: 'Save to folder', readOnlyHint: false, destructiveHint: true },
})
export default class SaveToFolderTool extends ToolContext {
  async execute(input: { folderId: string; file: FileInput }) {
    const file = this.files.get(input.file);
    await this.get(Folders).save(input.folderId, file.name ?? 'upload.pdf', await file.bytes());
    return `Saved ${file.name} (${file.size} bytes)`;
  }
}
```

`fileInput()` lists the exact `FileInput` schema the extension defines (`id`, `name`, `mimeType`, `size`, `digest`,
`data`), marked with `x-mcp-file`. Variations that clients recognize:

- optional: `fileInput().optional()`, or `fileInput().nullable()` (an `anyOf` with `null`)
- several files: `z.array(fileInput())`
- a digest the client must send: `fileInput({ digest: 'required' })`

A tool that declares `inputJsonSchema` or a Standard Schema uses `fileInputJsonSchema(options)` for the property.
Keep `x-mcp-file`, `allOf`, `anyOf`, `oneOf` and `patternProperties` off the root of the input schema: FrontMCP
refuses a root `x-mcp-file` at startup and warns about the others.

### 3. Read the bytes

`this.files.get(input.file)` returns a `FileHandle` with `bytes()`, `arrayBuffer()`, `text()`, `stream()`, `name`,
`mimeType`, `size` and `digest`. `this.files.list()` returns every file of the call. Before your tool runs, FrontMCP:

- refuses a file over `maxSize`, a type outside `accept`, two files with one id, and inline data over
  `maxInlineBytes` or not base64 of `size` bytes;
- on the retry of an upload, confirms the bytes arrived with the declared size, sniffs their type against `accept`
  (a PDF must start with `%PDF-`), and verifies the SHA-256 `digest` when the client sent one.

A refused file answers with an `isError` result (`_meta.code`: `FILE_TOO_LARGE`, `FILE_TYPE_REFUSED`,
`FILE_NOT_UPLOADED`, `FILE_CHECK_FAILED`, `UPLOAD_NOT_CHECKED`, `FILE_REFUSED`) and the tool does not run. A `Will` hook on the
`resolveFiles` stage of `tools:call-tool` can refuse a file (permission, quota) before any target is issued.

### 4. Return a file

```typescript
const offered = await this.files.offer({ name: 'orders.csv', mimeType: 'text/csv', data: csv });
return offered.delivered ? 'Exported orders.csv.' : "orders.csv was not delivered: this app can't receive files.";
```

The result lists the file in `_meta["io.modelcontextprotocol/files"].downloads` with its size, SHA-256 and a target
that serves `GET` and `Range` requests. Say what the file is in the result's text: clients don't show targets to the
model. A client that did not declare `download` gets no target (`delivered: false`); call
`this.files.requireDownload()` first in a tool that has nothing else to return, which answers `-32021`.

## How Clients Are Told Apart

The client declares the extension on each request, in `_meta["io.modelcontextprotocol/clientCapabilities"]`:

| The request                                           | An out-of-band file (size above 0, no `data`) | An inline file | A download    |
| ----------------------------------------------------- | --------------------------------------------- | -------------- | ------------- |
| 2026-07-28, declares `{ upload: {}, download: {} }`   | `upload_required`, then the retry             | Taken          | Listed        |
| 2026-07-28, declares nothing                          | `-32021` naming `upload`                      | Taken          | Not delivered |
| 2025-11-25 and earlier (treated as declaring nothing) | `-32021`                                      | Taken          | Not delivered |

## The Upload Exchange

- The `requestState` is sealed (HMAC) and bound to the tool, the arguments (compared as JSON values), the caller and
  each file's staging key. Another caller, changed arguments, an expired or edited state answer `-32602`.
- A tool unsafe to repeat (no `idempotentHint` or `readOnlyHint` annotation) accepts each upload `requestState` once,
  marked in the store the server keeps its accepted signed requests in (see
  [`create-workflow`](../../frontmcp-development/references/create-workflow.md)), on Workers the D1 database or Durable
  Object of `jobs.store`, `events.store` or `idempotency.store`: a second retry is `-32602`, so concurrent retries run
  the tool once. Without a store each instance keeps its own marks, and a serverless or edge server logs a warning at
  startup; in the deployment mode `distributed` the server does not start (since 2.0), unless
  `idempotency: { allowPerInstanceReplay: true }` is set. While the store fails, or does not answer within 5 seconds, the retry gets `UPLOAD_NOT_CHECKED`.
- The first call counts against the tool's `rateLimit` before its targets are issued; the first retry that brings the
  bytes is that same call and does not count again.
- Set `VAULT_SECRET` (or `JWT_SECRET`) to one value on every instance, so a retry can land on any of them.
- A tool that runs as a task (`execution.taskSupport: 'required'`) can't take uploaded files yet; with `'optional'`,
  a call with uploaded files runs inline.

## Storage

`MemoryFileStorage` keeps bytes in the process and serves `path` targets under the MCP address (`<mcp>/files/u/<token>`
for uploads, `<mcp>/files/d/<token>` for downloads). Each upload target takes one write of exactly the declared size,
carries a random 256-bit token, and stops working when its `requestState` expires. `new MemoryFileStorage({ maxBytes,
form: true })` caps the bytes it holds (256 MiB by default) and issues `multipart/form-data` POST targets. The files of
one caller, declared, uploaded and offered, hold at most half of `maxBytes`, or one larger file; the next one is
refused (`FILE_TOO_LARGE`) until earlier ones expire. A `FileStorage` of your own gets the caller's opaque key as
`caller` in each target request. `MemoryFileStorage` suits one instance; several instances need a `FileStorage` whose
targets all of them reach, such as an object store with pre-signed one-write URLs (`targets: 'url'`). Over stdio, which
has no MCP address, only `url` targets work.

## Testing

```typescript
test.use({ server: './src/main.ts', protocolVersion: '2026-07-28', publicMode: true });

test('saves an uploaded PDF', async ({ server }) => {
  const client = await server
    .createClientBuilder()
    .withCapabilities({ extensions: { 'io.modelcontextprotocol/files': { upload: {}, download: {} } } })
    .buildAndConnect();
  const pdf = { data: pdfBytes, name: 'q3.pdf', mimeType: 'application/pdf' };

  expect(
    await client.tools.call('save_to_folder', { folderId: 'f1', file: client.files.inputOf(pdf) }),
  ).toRequireUpload();
  expect(await client.tools.callWithFiles('save_to_folder', { folderId: 'f1' }, { file: pdf })).toBeSuccessful();
});
```

`callWithFiles` builds each `FileInput`, uploads to the targets and sends the retry; `inline: true` sends a file
inline. `client.files.upload(target, file)`, `client.files.downloadsOf(result)` and `client.files.download(target,
range)` drive the steps one by one.

## Common Patterns

| Pattern                   | Correct                                              | Incorrect                                       | Why                                                              |
| ------------------------- | ---------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------- |
| Reading the file          | `await this.files.get(input.file).bytes()`           | `Buffer.from(input.file.data, 'base64')`        | An uploaded file has no `data`; `get` returns checked bytes      |
| Adding a file argument    | A new tool with `fileInput()`                        | A `fileInput()` added to a tool clients use now | A client without the extension can't fill the argument           |
| Returning a file          | `this.files.offer(...)`, and a sentence in `content` | A URL in the result text                        | Targets stay out of model context; clients check size and digest |
| Large files on many nodes | A shared `FileStorage` with `url` targets            | `MemoryFileStorage` behind a load balancer      | The retry can land on an instance that never saw the bytes       |

## Verification Checklist

- [ ] `files` is set in `@FrontMcp`, and `server/discover` lists `io.modelcontextprotocol/files`
- [ ] Each file argument uses `fileInput()`, never on the schema root
- [ ] The tool reads bytes with `this.files.get()`, and states its size and type limits in its description
- [ ] A tool that saves a file has `destructiveHint: true`; one safe to repeat has `idempotentHint: true`
- [ ] Downloads are described in the result's text
- [ ] Tests cover inline, the two-call upload, and a client without the extension

## Troubleshooting

| Problem                                   | Cause                                                           | Solution                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `-32021` on a call with a file            | The client did not declare `upload`, or speaks 2025-11-25       | Declare the extension, or send the file inline                                                                 |
| `-32602` on the retry                     | Changed arguments, another caller, an expired or reused state   | Start a new call; for a tool whose effect must not run twice, first check whether the earlier call took effect |
| `FILE_NOT_UPLOADED`                       | The retry came before the PUT succeeded, or on another instance | Retry after a 2xx; share the storage and `VAULT_SECRET` across instances                                       |
| `discover` lists no `upload`              | Over stdio with `MemoryFileStorage`, or in the browser          | Use a storage with `url` targets, or send files inline                                                         |
| `files.get()` throws `FILES_NOT_ACCEPTED` | The server has no `files` option                                | Set `files` in `@FrontMcp`                                                                                     |

## Reference

- Extension draft: <https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md>
- Related: `annotations.md`, `idempotency.md`, `execution-context.md`, `testing.md`
