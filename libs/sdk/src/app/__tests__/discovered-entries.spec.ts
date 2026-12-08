import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  App,
  LogLevel,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  tool,
  ToolContext,
} from '../../common';
import { DiscoveredEntryConflictError, InvalidDiscoveredEntryError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { assertStaticStartupConfig } from '../../front-mcp/static-startup.check';
import { listsWithDiscovered, withDiscoveredEntries } from '../discovered-entries';

@Tool({ name: 'add', inputSchema: { a: z.number(), b: z.number() } })
class AddTool extends ToolContext {
  async execute({ a, b }: { a: number; b: number }) {
    return { sum: a + b };
  }
}

@Tool({ name: 'add', description: 'the listed one', inputSchema: {} })
class ListedAddTool extends ToolContext {
  async execute() {
    return { listed: true };
  }
}

const multiply = tool({ name: 'multiply', inputSchema: { a: z.number(), b: z.number() } })(({ a, b }) => ({
  product: a * b,
}));

@Resource({ name: 'readme', uri: 'docs://readme' })
class ReadmeResource extends ResourceContext {
  async execute() {
    return { contents: [{ uri: 'docs://readme', text: 'hello' }] };
  }
}

@ResourceTemplate({ name: 'ticket', uriTemplate: 'tickets://{id}', mimeType: 'text/plain' })
class TicketTemplate extends ResourceContext<{ id: string }> {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'ticket' }] };
  }
}

@Tool({ name: 'add', inputSchema: {}, authorities: 'admin' })
class GuardedAddTool extends ToolContext {
  async execute() {
    return { guarded: true };
  }
}

@Prompt({ name: 'greet', arguments: [] })
class GreetPrompt extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

describe('discovered entries (#1639)', () => {
  it('adds discovered tools, resources and prompts after the listed ones, in file order', () => {
    const merged = withDiscoveredEntries({
      tools: [ListedAddTool],
      discover: {
        tools: [
          { file: 'src/tools/add.tool.ts', entry: AddTool },
          { file: 'src/tools/multiply.tool.ts', entry: multiply },
        ],
        resources: [{ file: 'src/resources/readme.resource.ts', entry: ReadmeResource }],
        prompts: [{ file: 'src/prompts/greet.prompt.ts', entry: GreetPrompt }],
      },
    });

    expect(merged.tools).toEqual([ListedAddTool, multiply]);
    expect(merged.resources).toEqual([ReadmeResource]);
    expect(merged.prompts).toEqual([GreetPrompt]);
  });

  it('fails on two discovered files with one name, naming both files', () => {
    expect(() =>
      withDiscoveredEntries({
        discover: {
          tools: [
            { file: 'src/tools/add.tool.ts', entry: AddTool },
            { file: 'src/tools/math/add.tool.ts', entry: ListedAddTool },
          ],
        },
      }),
    ).toThrow(new DiscoveredEntryConflictError('tool', 'add', 'src/tools/add.tool.ts', 'src/tools/math/add.tool.ts'));
  });

  it('takes the explicit entry when two discovered files share its name', () => {
    const merged = withDiscoveredEntries({
      tools: [ListedAddTool],
      discover: {
        tools: [
          { file: 'src/tools/add.tool.ts', entry: AddTool },
          { file: 'src/tools/math/add.tool.ts', entry: GuardedAddTool },
        ],
      },
    });

    expect(merged.tools).toEqual([ListedAddTool]);
  });

  it('adds a discovered resource template, by its uriTemplate, beside a listed one', () => {
    const merged = withDiscoveredEntries({
      resources: [TicketTemplate],
      discover: {
        resources: [
          { file: 'src/resources/readme.resource.ts', entry: ReadmeResource },
          { file: 'src/resources/ticket.resource.ts', entry: TicketTemplate },
        ],
      },
    });

    expect(merged.resources).toEqual([TicketTemplate, ReadmeResource]);
  });

  it('leaves out of the static scan a discovered entry an explicit one overrides', () => {
    const metadata = {
      tools: [ListedAddTool],
      resources: [TicketTemplate],
      discover: {
        tools: [
          { file: 'src/tools/add.tool.ts', entry: GuardedAddTool },
          { file: 'src/tools/multiply.tool.ts', entry: multiply },
        ],
        resources: [{ file: 'src/resources/ticket.resource.ts', entry: TicketTemplate }],
      },
    };

    expect(listsWithDiscovered(metadata)).toMatchObject({
      tools: [ListedAddTool, multiply],
      resources: [TicketTemplate],
    });

    @App({ name: 'calc', tools: metadata.tools, discover: metadata.discover })
    class CalcApp {}
    expect(() =>
      assertStaticStartupConfig({ info: { name: 'discover', version: '1.0.0' }, apps: [CalcApp] }),
    ).not.toThrow();
  });

  it('still scans the authorities of a discovered entry nothing overrides', () => {
    @App({ name: 'calc', discover: { tools: [{ file: 'src/tools/add.tool.ts', entry: GuardedAddTool }] } })
    class CalcApp {}

    expect(() => assertStaticStartupConfig({ info: { name: 'discover', version: '1.0.0' }, apps: [CalcApp] })).toThrow(
      /authorities/,
    );
  });

  it('fails on a discovered file whose default export is not of its folder', () => {
    expect(() =>
      withDiscoveredEntries({ discover: { prompts: [{ file: 'src/prompts/add.ts', entry: AddTool as never }] } }),
    ).toThrow(InvalidDiscoveredEntryError);
  });

  it('serves the discovered tools of an app', async () => {
    @App({
      name: 'calc',
      discover: { tools: [{ file: 'src/tools/add.tool.ts', entry: AddTool }] },
      tools: [multiply],
    })
    class CalcApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name: 'discover', version: '1.0.0' },
      apps: [CalcApp],
      logging: { level: LogLevel.Off },
    });
    try {
      const names = (await server.listTools()).tools.map((listed) => listed.name).sort();
      expect(names).toEqual(['add', 'multiply']);
      await expect(server.callTool('add', { a: 2, b: 3 })).resolves.toMatchObject({ structuredContent: { sum: 5 } });
    } finally {
      await server.dispose();
    }
  });
});
