# Plugins and adapters

How to write a plugin or an adapter for FrontMCP: whether you need one, where it is published, and what a finished package has. [CONTRIBUTING.md](../../CONTRIBUTING.md) has the setup and the commands.

## Do you need a package?

Often you don't. Go through this table from the top:

| You have                                                         | Use                                                                                 | Code to publish |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------- |
| A service that already has an MCP server                         | `App.remote('https://example.com/mcp', { namespace: 'example' })`, in `apps`        | None            |
| An API with an OpenAPI document                                  | `OpenapiAdapter` from `@frontmcp/adapter-openapi`: one tool per operation           | None            |
| A few calls to one API                                           | A `@Tool` for each, in your own app                                                 | None            |
| Another source that describes tools, such as a schema or a table | An adapter                                                                          | An adapter      |
| Something many tools need, such as caching, memory or approval   | One of the [official plugins](https://frontmcp.dev/reference/plugins), or a new one | A plugin        |

## What a plugin is

A plugin adds a feature to the tools, resources and prompts a server already has. It is a class with `@Plugin`, and extends `DynamicPlugin` when it takes options. It can bring hooks that run around each call, providers, a property on `this` (such as `this.remember`), fields for `@Tool`, and tools of its own.

```ts
@App({ id: 'shop', name: 'Shop', tools: [GetPrice], plugins: [CachePlugin.init({ type: 'memory' })] })
class ShopApp {}
```

The skill reference [create-plugin](../../libs/skills/catalog/frontmcp-development/references/create-plugin.md) shows how to write one.

## What an adapter is

An adapter makes tools, resources and prompts from another source when the server starts. It is a class with `@Adapter` that extends `DynamicAdapter`, and its `fetch()` returns them:

```ts
import { Adapter, DynamicAdapter, tool, z, type FrontMcpAdapterResponse } from '@frontmcp/sdk';

@Adapter({ name: 'acme', description: 'One tool per Acme report' })
export class AcmeAdapter extends DynamicAdapter<AcmeAdapterOptions> {
  options: { name: string } & AcmeAdapterOptions;

  constructor(options: { name: string } & AcmeAdapterOptions) {
    super();
    this.options = options;
  }

  async fetch(): Promise<FrontMcpAdapterResponse> {
    const reports = await listReports(this.options);
    return {
      tools: reports.map(({ id }) =>
        tool({
          name: `acme_${id}`,
          description: 'Run one Acme report and return its rows',
          inputSchema: { month: z.string() },
        })(({ month }) => runReport(this.options, id, month)),
      ),
    };
  }
}
```

An app lists it in `adapters`: `adapters: [AcmeAdapter.init({ name: 'acme', apiKey })]`. The skill reference [create-adapter](../../libs/skills/catalog/frontmcp-development/references/create-adapter.md) has more, such as options that come from a provider.

### From an API client to an adapter

A class that calls an API is a good start, but a server can't use it yet: it has no tools a model could call. To make it an adapter:

1. Extend `DynamicAdapter`, add `@Adapter`, and take the API's address and key as options.
2. In `fetch()`, return one tool per operation a model should have. Each tool has a name, a description and an input schema, and calls your client.
3. Export the class from the package's `index.ts`, so an app can import it.
4. Test it with Jest: what `fetch()` returns, and what a tool sends and answers with the API replaced by a fake.

If the tools are always the same, plain `@Tool` classes in an `@App` do the same with less code. The npm package can export that app.

## Official or community

**Official packages** are in this repository. They are for protocols, formats and features that many servers need. The maintainers keep them working with every release, so there are few of them.

|         | Folder                    | Package                    |
| ------- | ------------------------- | -------------------------- |
| Plugin  | `plugins/plugin-<name>`   | `@frontmcp/plugin-<name>`  |
| Adapter | `adapters/adapter-<name>` | `@frontmcp/adapter-<name>` |

`@frontmcp/plugins` and `@frontmcp/adapters` are meta packages, which re-export some of them.

**Community packages** are your own npm packages, in your own repository. An adapter for one service is best as one: you know the service, and you can release a fix the day its API changes.

- Name it so people find it: `frontmcp-adapter-<service>` or `frontmcp-plugin-<feature>`, or use your own npm scope. Only the maintainers publish under `@frontmcp`.
- It uses the same public packages as the official ones: `@frontmcp/sdk`, and `@frontmcp/utils` for hashing, encryption, files and storage. If something you need isn't exported, open an issue.

**Open an issue first** for a new official package, with the "New plugin or adapter" template. We agree on whether it belongs here, its name and its options before you write the code. A pull request that adds one without an issue will be asked for one.

## Start from the generator

In an Nx workspace with `@frontmcp/nx`, this writes a package you can publish:

```bash
npx nx g @frontmcp/nx:lib acme --libType=adapter --publishable --importPath=frontmcp-adapter-acme
```

Use `--libType=plugin` for a plugin. You get the class, a test, a README with the sections below, a `package.json`, and `examples/basic`: a small server that uses the package, with its own test. The parts to write are marked `TODO`.

For an official package, copy the layout of [`plugins/plugin-cache`](../../plugins/plugin-cache) instead. Plugins and adapters here share its build targets and its test setup. It is also the only one with an example so far. For the README, take [`adapters/adapter-openapi`](../../adapters/adapter-openapi/README.md), which has every section below.

## Checklist

For a package in this repository, all of it. For your own, the same list makes a good package.

- [ ] **Class and options.** The class extends `DynamicPlugin` or `DynamicAdapter`, and `init()` takes typed options. The defaults are safe. A wrong option fails when the server starts, with a message that names the option.
- [ ] **Exports.** `index.ts` exports the class, its options type and its errors.
- [ ] **README** with the [fixed sections](#readme-sections).
- [ ] **An example that runs**, in `examples/basic`: a small server that uses the package by its published name. It is type checked, and a test calls it.
- [ ] **Unit tests** in Jest, beside the code (`*.spec.ts`), errors included. Tests written for another test runner do not run here.
- [ ] **End-to-end tests** when it changes what a client sees or sends, in `apps/e2e/demo-e2e-<feature>`.
- [ ] **Security**: the [points below](#security-points).
- [ ] **Skills catalog**: an entry in [`official-plugins`](../../libs/skills/catalog/frontmcp-development/references/official-plugins.md) or [`official-adapters`](../../libs/skills/catalog/frontmcp-development/references/official-adapters.md).
- [ ] **Docs page** on [frontmcp.dev](https://frontmcp.dev). It is in another repository: describe the package in the pull request's "User-facing change" section, and the maintainers write the page from it.
- [ ] **Release notes.** They are written from the titles and descriptions of the pull requests, so there is no changelog file to edit. A breaking change also gets an entry in `BREAKING_CHANGES.v2.md` and `breaking-changes.v2.json`.

## README sections

The README is the package's page on npm. It starts with `# <package name>` and a few sentences on what the package does and when to use it. Then these sections, with these names and in this order. Others can come between them.

| Section              | What it says                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| `## Install`         | The command, the Node.js version, and optional packages with the option that needs them                     |
| `## Usage`           | The shortest app that uses the package, complete enough to copy, and where the example is                   |
| `## Options`         | A table: every option, its default, and what it changes                                                     |
| `## Several callers` | What is kept from one call to the next, who can read it back, and what happens to a caller with no identity |
| `## Security`        | What the package trusts, what it checks, and what is left to the host                                       |
| `## Limits`          | Timeouts, sizes and counts with their defaults, and what isn't supported                                    |
| `## License`         | The license                                                                                                 |

Write what you have checked by running it. "Nothing is kept between calls" is a good section when it is true.

`node scripts/check-plugin-packages.mjs` checks the packages of this repository: that the README has these sections and that an example, where there is one, is type checked. The packages from before this page still have gaps. The script lists the sections their READMEs lack, with a reason for each, and the list only gets shorter. It does not ask them for an example yet: only `plugin-cache` has one.

## Security points

One server answers many callers, a model reads what tools answer, and the host pays for every request. So:

- **Take the caller from the request.** In a tool, `this.auth` is the caller. An argument that says who is calling is only a claim. State that lives longer than one request is kept per caller. `isOtherCaller(a, b)` from `@frontmcp/sdk` compares the `this.authInfo` of two callers. It returns `false` when it can't tell, for a caller with no identity or for two anonymous ones, so key what you keep for those by session. [State the plugin keeps per caller](../../libs/skills/catalog/frontmcp-development/references/create-plugin.md#state-the-plugin-keeps-per-caller) has the code.
- **Keep secrets out of what others read.** Keys and tokens come from options. They never appear in a log line, an error message, a tool's answer or a description.
- **Limit everything.** Each request to another system has a timeout, and each answer a largest size. A cache or a queue has a largest number of entries. The server waits for an adapter's `fetch()` when it starts, so a request without a timeout can hold up the start.
- **Text from elsewhere is data.** Names, descriptions and answers from another system reach a model, which may follow what they say. Return them as results, say where they came from, and don't build instructions from them.
- **Only the host sets network addresses.** The address comes from an option, never from a tool's argument. When a document or an answer names another address, don't follow it unless the host allowed it, redirects included.

[SECURITY.md](../../SECURITY.md) says how to report a vulnerability.
