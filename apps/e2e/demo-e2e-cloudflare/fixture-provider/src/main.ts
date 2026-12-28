import 'reflect-metadata';

import { App, event, FrontMcp, prompt, resource, skill, tool, z } from '@frontmcp/sdk';

/** One entry of each kind for each of these providers, named after it. */
const PROVIDERS = ['cloudflare', 'bare'];

const tools = PROVIDERS.map((provider) =>
  tool({
    name: `tool_${provider}`,
    description: `Offered where the provider is ${provider}`,
    inputSchema: {},
    outputSchema: { provider: z.string() },
    availableWhen: { provider: [provider] },
  })((_input, context) => ({ provider: context.runtimeContext.provider })),
);

const resources = PROVIDERS.map((provider) =>
  resource({
    name: `resource_${provider}`,
    uri: `provider://${provider}`,
    availableWhen: { provider: [provider] },
  })((uri) => ({ contents: [{ uri, text: provider }] })),
);

const prompts = PROVIDERS.map((provider) =>
  prompt({
    name: `prompt_${provider}`,
    arguments: [],
    availableWhen: { provider: [provider] },
  })(() => ({ messages: [{ role: 'user', content: { type: 'text', text: provider } }] })),
);

const skills = PROVIDERS.map((provider) =>
  skill({
    name: `skill-${provider}`,
    description: `Offered where the provider is ${provider}`,
    instructions: `Work on ${provider}.`,
    availableWhen: { provider: [provider] },
  }),
);

const events = PROVIDERS.map((provider) =>
  event({
    name: `event.${provider}`,
    description: `Offered where the provider is ${provider}`,
    payloadSchema: { id: z.string() },
    delivery: ['poll'],
    availableWhen: { provider: [provider] },
    check: () => ({ events: [], cursor: '0' }),
  }),
);

@App({ id: 'cf-provider-app', name: 'cf-provider-app', tools, resources, prompts, skills, events })
class CfProviderApp {}

@FrontMcp({
  info: { name: 'cf-provider-fixture', version: '1.0.0' },
  apps: [CfProviderApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
})
class CfProviderServer {}

export default CfProviderServer;
