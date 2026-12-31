import 'reflect-metadata';

import { z, ZodError } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { checkedElicitAnswer } from '../../elicitation/helpers/checked-elicit-answer';
import { validateElicitationContent } from '../../elicitation/helpers/validate-elicitation-content';
import { InvalidInputError } from '../../errors/mcp.error';
import {
  Agent,
  AgentContext,
  App,
  Event,
  EventContext,
  Job,
  JobContext,
  jsonSchema,
  Prompt,
  PromptContext,
  ResourceContext,
  ResourceTemplate,
  Skill,
  Tool,
  ToolContext,
  Workflow,
} from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { parseWorkflowInput } from '../../workflow/workflow.utils';
import { resolveEntrySchema } from '../entry-schema';
import { parseGiven } from '../parse-given';

const NOTE = 'the value is large: there can be more problems than the ones named';

const listSchema = { ids: z.array(z.string()) };
const listJsonSchema = { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } } as const;

@Tool({ name: 'import-list', inputSchema: listSchema })
class ImportListTool extends ToolContext {
  async execute(input: { ids: string[] }) {
    return { count: input.ids.length };
  }
}

@Agent({
  name: 'list-agent',
  inputSchema: listSchema,
  llm: { adapter: { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) } },
})
class ListAgent extends AgentContext {}

@Job({ name: 'list-job', inputSchema: listSchema, outputSchema: { count: z.number() } })
class ListJob extends JobContext {
  async execute(input: { ids: string[] }) {
    return { count: input.ids.length };
  }
}

@Workflow({ name: 'list-workflow', inputSchema: listSchema, steps: [{ id: 'only', jobName: 'list-job' }] })
class ListWorkflow {}

@Prompt({ name: 'list-prompt', argsSchema: listSchema as never })
class ListPrompt extends PromptContext {
  async execute() {
    return 'list';
  }
}

@ResourceTemplate({ name: 'list-template', uriTemplate: 'list://{ids}', paramsSchema: listSchema as never })
class ListTemplate extends ResourceContext {
  async execute(uri: string) {
    return { text: uri };
  }
}

@Event({ name: 'list.changed', inputSchema: listSchema, payloadSchema: listSchema })
class ListChanged extends EventContext {}

@Skill({ name: 'import-guide', description: 'How to import a list', instructions: 'Send the ids.' })
class ImportGuide {}

@App({
  id: 'lists',
  name: 'Lists',
  tools: [ImportListTool],
  agents: [ListAgent],
  jobs: [ListJob],
  workflows: [ListWorkflow],
  prompts: [ListPrompt],
  resources: [ListTemplate],
  events: [ListChanged],
  skills: [ImportGuide],
})
class ListsApp {}

type Problem = { message: string };

type Refusal = typeof InvalidInputError | typeof ZodError;

/** The problems of a refusal: of the call's error, or of the ZodError that the caller of the method turns into one. */
async function problemsOf(run: () => unknown, refusal: Refusal): Promise<Problem[]> {
  const error = await Promise.resolve()
    .then(run)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  expect(error).toBeInstanceOf(refusal);
  const problems = error instanceof ZodError ? error.issues : (error as InvalidInputError).validationErrors;
  return problems as Problem[];
}

/** The start of a refusal, longer than one that names the first problems only. */
const startOf = ({ message }: { message?: string } = {}) => message?.slice(0, 200);

describe('a large input', () => {
  let handler: TestFetchServer['handler'];
  let scope: Scope;

  beforeAll(async () => {
    const server = await createTestFetchServer({
      info: { name: 'large-inputs', version: '1.0.0' },
      apps: [ListsApp],
      jobs: { enabled: true },
    });
    handler = server.handler;
    scope = server.instance.getScopes()[0] as Scope;
  });

  afterAll(async () => {
    await scope.dispose();
  });

  const inputs: [string, Refusal, (input: Record<string, unknown>) => unknown][] = [
    ['a tool', ZodError, (input) => toolNamed('import-list').parseInput({ name: 'import-list', arguments: input })],
    [
      'an agent',
      ZodError,
      (input) => found(scope.agents.findByName('list-agent')).parseInput({ name: '', arguments: input }),
    ],
    ['a job', ZodError, (input) => found(scope.jobs?.findByName('list-job')).parseInput(input)],
    [
      'a workflow',
      InvalidInputError,
      (input) => parseWorkflowInput(found(scope.workflows?.findByName('list-workflow')), input),
    ],
    [
      'a prompt',
      InvalidInputError,
      (input) => found(scope.prompts.findByName('list-prompt')).parseArguments(input as never),
    ],
    ['a resource template', InvalidInputError, (input) => templateNamed('list-template').parseParams(input as never)],
    ['a subscription', ZodError, (input) => found(scope.events?.findByName('list.changed')).parseArguments(input)],
    ['a published event', ZodError, (input) => found(scope.events?.findByName('list.changed')).parsePayload(input)],
    [
      'an elicitation answer',
      InvalidInputError,
      (input) => checkedElicitAnswer({ status: 'accept', content: input }, z.object(listSchema)),
    ],
  ];

  it.each(inputs)('names the first problems of a large list for %s', async (_name, refusal, parse) => {
    const problems = await problemsOf(() => parse({ ids: Array(5_000).fill(1) }), refusal);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatchObject({ path: ['ids', 0], message: 'Invalid input: expected string, received number' });
    expect(problems[1]).toMatchObject({ path: [], message: NOTE });
  });

  it.each(inputs)('names every problem of a small list for %s', async (_name, refusal, parse) => {
    const problems = await problemsOf(() => parse({ ids: [1, 'b', 3] }), refusal);

    expect(problems.map(({ message }) => message)).toEqual(
      Array(2).fill('Invalid input: expected string, received number'),
    );
  });

  it.each(inputs)('takes a large list that fits for %s', async (_name, _refusal, parse) => {
    const ids = Array.from({ length: 5_000 }, (_, index) => `${index}`);

    expect(await parse({ ids })).toMatchObject({});
  });

  it('names the first problems of the answers that a request brings along', async () => {
    const inputResponses = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`k${index}`, 1]));
    const params = { name: 'import-list', arguments: { ids: [] }, inputResponses };
    const { message } = await rpc20260728(handler, 'tools/call', params);

    expect(message.error?.code).toBe(-32602);
    expect(startOf(message.error)).toBe(
      `Invalid params: params.inputResponses.k0: Invalid input: expected record, received number; ${NOTE}`,
    );
  });

  it('names the first problems of a large list in a search for skills', async () => {
    const { message } = await rpc20260728(handler, 'frontmcp/skills/search', {
      query: 'list',
      tags: Array(5_000).fill(1),
    });
    const problem = 'params.tags.0: Invalid input: expected string, received number';

    expect(message.error?.code).toBe(-32602);
    expect(startOf(message.error)).toBe(`Invalid params: ${problem}; ${NOTE}`);
  });

  describe('in a session', () => {
    const post = (body: object, headers: Record<string, string> = {}) =>
      handler(
        new Request('http://localhost/', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
        }),
      );
    let session: Record<string, string>;

    async function search(params: object): Promise<{ result?: unknown; error: Problem }> {
      const text = await (await post({ method: 'frontmcp/skills/search', params }, session)).text();
      return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text);
    }

    beforeAll(async () => {
      const clientInfo = { name: 'spec-client', version: '1.0.0' };
      const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo };
      const { headers } = await post({ method: 'initialize', params });
      session = {
        'mcp-session-id': String(headers.get('mcp-session-id')),
        'mcp-protocol-version': '2025-06-18',
      };
    });

    it('names the first problems of a large list in a search for skills', async () => {
      const { error } = await search({ query: 'list', tags: Array(5_000).fill(1) });
      const problem = 'params.tags.0: Invalid input: expected string, received number';

      expect(startOf(error)).toBe(`MCP error -32602: Invalid params: ${problem}; ${NOTE}`);
    });

    it('answers a search for skills that fits', async () => {
      const { result } = await search({ query: 'import list', tags: [], _meta: { progressToken: 1 } });

      expect(result).toMatchObject({ skills: [{ name: 'import-guide' }] });
    });
  });

  it('names the first problems of a large list for the answer that a client sends', () => {
    const { success, errors } = validateElicitationContent({ ids: Array(5_000).fill(1) }, listJsonSchema);

    expect(success).toBe(false);
    expect(errors).toHaveLength(2);
    expect(errors?.[1]).toEqual({ path: [], message: NOTE });
  });

  it('leaves the problems of a JSON Schema to its own check', async () => {
    const { zod } = resolveEntrySchema(jsonSchema(listJsonSchema));

    const problems = await problemsOf(() => parseGiven(zod, { ids: Array(5_000).fill(1) }), ZodError);

    expect(problems.map(({ message }) => message)).not.toContain(NOTE);
  });

  function toolNamed(name: string) {
    return found(scope.tools.getTools(true).find((tool) => tool.name === name));
  }

  function templateNamed(name: string) {
    return found(scope.resources.getResourceTemplates().find((template) => template.name === name));
  }

  function found<T>(entry: T | undefined): T {
    if (entry === undefined) throw new Error('the entry is not registered');
    return entry;
  }
});
