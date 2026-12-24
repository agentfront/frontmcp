import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, FrontMcp, Plugin, Prompt, PromptContext, Provider, Tool, ToolContext } from '../../common';
import { normalizeEsmExport, optionsNotLoaded } from '../esm-manifest';

@Tool({ name: 'echo', inputSchema: { message: z.string() } })
class EchoTool extends ToolContext {
  async execute({ message }: { message: string }) {
    return message;
  }
}

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@Prompt({ name: 'greet', arguments: [] })
class GreetPrompt extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

@Provider({ name: 'StatusStore' })
class StatusStore {}

@App({ name: 'status', providers: [StatusStore], tools: [EchoTool], prompts: [GreetPrompt] })
class StatusApp {}

@App({ name: 'health', tools: [PingTool] })
class HealthApp {}

describe('normalizeEsmExport() of a default-exported decorated class', () => {
  it("reads an @App class's entries", () => {
    const manifest = normalizeEsmExport({ default: StatusApp });

    expect(manifest).toMatchObject({
      name: 'status',
      version: '0.0.0',
      providers: [StatusStore],
      tools: [EchoTool],
      prompts: [GreetPrompt],
    });
  });

  it('reads exported @Provider classes as the providers of a package of decorated named exports', () => {
    const manifest = normalizeEsmExport({ EchoTool, StatusStore });

    expect(manifest).toMatchObject({ tools: [EchoTool], providers: [StatusStore] });
  });

  it("reads a @FrontMcp server's entries and those of its @App classes", () => {
    @FrontMcp({ info: { name: 'acme-status', version: '2.1.0' }, serve: false, apps: [StatusApp, HealthApp] })
    class Server {}

    const manifest = normalizeEsmExport({ default: Server });

    expect(manifest).toMatchObject({
      name: 'acme-status',
      version: '2.1.0',
      providers: [StatusStore],
      tools: [EchoTool, PingTool],
      prompts: [GreetPrompt],
    });
  });
});

describe('optionsNotLoaded()', () => {
  @Plugin({ name: 'audit' })
  class AuditPlugin {}

  @App({ name: 'audited', tools: [PingTool], plugins: [AuditPlugin], auth: { mode: 'public' } })
  class AuditedApp {}

  it('names what an exported @App or @FrontMcp declares beside its entries', () => {
    @FrontMcp({
      info: { name: 'acme', version: '1.0.0' },
      serve: false,
      apps: [AuditedApp],
      throttle: { enabled: true },
    })
    class Server {}

    expect(optionsNotLoaded({ default: AuditedApp })).toEqual(['plugins', 'auth']);
    expect(optionsNotLoaded({ default: Server })).toEqual(['plugins', 'auth', 'throttle']);
  });

  it('names the plugins of a manifest or of named exports', () => {
    const manifest = { name: '@acme/tools', version: '1.0.0', tools: [PingTool], plugins: [AuditPlugin] };

    expect(optionsNotLoaded({ default: manifest })).toEqual(['plugins']);
    expect(optionsNotLoaded(manifest)).toEqual(['plugins']);
  });

  it('is empty for an export whose entries are all it declares', () => {
    @FrontMcp({ info: { name: 'acme', version: '1.0.0' }, serve: false, apps: [StatusApp], http: { port: 0 } })
    class Server {}

    for (const exported of [StatusApp, Server, EchoTool, { tools: [EchoTool], events: 'an export' }]) {
      expect(optionsNotLoaded({ default: exported })).toEqual([]);
    }
    expect(optionsNotLoaded({ EchoTool })).toEqual([]);
  });
});
