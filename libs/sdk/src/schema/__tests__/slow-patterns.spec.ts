import 'reflect-metadata';

import { Type } from '@sinclair/typebox';

import { z } from '@frontmcp/lazy-zod';

import {
  App,
  job,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  prompt,
  resourceTemplate,
  tool,
  workflow,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const warnings: string[] = [];

@LogTransport({ name: 'SlowPatternCapture', description: 'Captures the warnings about patterns' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.message.includes('can take too long')) warnings.push(record.message);
  }
}

const SLOW = '^([^,]+,?)+$';
const tags = { type: 'object', properties: { tags: { type: 'string', pattern: SLOW } } } as const;
const nothing = { type: 'object', properties: {} } as const;

const tagged = tool({ name: 'tagged', inputSchema: tags, outputSchema: tags })(() => ({ tags: 'a' }));
const typed = tool({ name: 'typed', inputSchema: Type.Object({ name: Type.String({ pattern: '^(a|a)*$' }) }) })(
  () => 1,
);
const usual = tool({
  name: 'usual',
  inputSchema: { type: 'object', properties: { mail: { type: 'string', pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' } } },
})(() => 1);
const anchored = tool({
  name: 'anchored',
  inputSchema: {
    ...tags,
    additionalProperties: { $ref: '#tag' },
    $defs: { tag: { $anchor: 'tag', type: 'string' } },
    examples: [{ $ref: './tags.json' }],
  },
})(() => 1);
const ofZod = tool({ name: 'of_zod', inputSchema: { tags: z.string().regex(/^([^,]+,?)+$/) } })(() => 1);
const sort = job({ name: 'sort', inputSchema: tags, outputSchema: nothing })(() => ({}));
const sorting = workflow({ name: 'sorting', inputSchema: tags, steps: [{ id: 'sort', jobName: 'sort' }] });
const describeTags = prompt({ name: 'describe_tags', argsSchema: tags })(() => ({ messages: [] }));
const byTags = resourceTemplate({ name: 'by_tags', uriTemplate: 'tags://{tags}', paramsSchema: tags })(() => ({
  contents: [],
}));
const notConverted = () => {
  throw new Error('No JSON Schema');
};
const unconvertible = {
  '~standard': {
    version: 1,
    vendor: 'json-schema',
    validate: (value: unknown) => ({ value }),
    jsonSchema: { input: notConverted, output: notConverted },
  },
} as const;
const byId = resourceTemplate({ name: 'by_id', uriTemplate: 'ids://{id}', paramsSchema: unconvertible })((uri) => ({
  contents: [{ uri, text: 'found' }],
}));

@App({
  id: 'desk',
  name: 'Desk',
  tools: [tagged, typed, usual, anchored, ofZod],
  jobs: [sort],
  workflows: [sorting],
  prompts: [describeTags],
  resources: [byTags, byId],
})
class DeskApp {}

describe('the patterns of the entries of a server', () => {
  it('bring one warning each at the start where 1,000 characters can take too long', async () => {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'slow-patterns', version: '1.0.0' },
      apps: [DeskApp],
      jobs: { enabled: true },
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    });

    try {
      const uncounted = warnings.filter((text) => text.includes("can't be counted"));
      expect(uncounted).toEqual([
        'Tool "anchored": its inputSchema has a pattern that can take too long, and $ref at /additionalProperties, behind ' +
          "which the texts for it can't be counted. Every call is refused. Refer to each schema with a $ref such as " +
          '#/$defs/name, and leave out the $id of a schema inside another one.',
      ]);
      const places = warnings
        .filter((text) => !uncounted.includes(text))
        .map((text) => text.replace(/, which can take too long .*/, ''));
      expect(places.sort()).toEqual([
        `Job "sort": its inputSchema has the pattern ${SLOW} at /properties/tags`,
        `Prompt "describe_tags": its argsSchema has the pattern ${SLOW} at /properties/tags`,
        `Resource template "by_tags": its paramsSchema has the pattern ${SLOW} at /properties/tags`,
        `Tool "anchored": its inputSchema has the pattern ${SLOW} at /properties/tags`,
        `Tool "tagged": its inputSchema has the pattern ${SLOW} at /properties/tags`,
        `Tool "tagged": its outputSchema has the pattern ${SLOW} at /properties/tags`,
        'Tool "typed": its inputSchema has the pattern ^(a|a)*$ at /properties/name',
        `Workflow "sorting": its inputSchema has the pattern ${SLOW} at /properties/tags`,
      ]);
      expect(warnings[0]).toContain('The call is refused then, before the text is matched.');
      expect(warnings[0]).toContain('for a list ^[^,]+(,[^,]+)*,?$ and not ^([^,]+,?)+$');

      expect((await server.readResource('ids://7')).contents).toEqual([expect.objectContaining({ text: 'found' })]);
      expect((await server.callTool('tagged', { tags: 'a,b' })).isError).toBeFalsy();
      const refused = await server.callTool('tagged', { tags: `${'word,'.repeat(8)},` });
      expect(refused).toMatchObject({ isError: true, _meta: { code: 'INVALID_INPUT' } });
      expect(JSON.stringify(refused.content)).toContain('a text of 41 characters is not matched with ');
    } finally {
      await server.dispose();
    }
  });
});
