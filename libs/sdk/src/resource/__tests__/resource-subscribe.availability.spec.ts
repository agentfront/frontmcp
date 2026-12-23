import 'reflect-metadata';

import { type ReadResourceResult } from '@frontmcp/protocol';

import { App, LogLevel, Resource, ResourceContext, Skill, SkillContext, Tool, ToolContext } from '../../common';
import { connect } from '../../direct';
import type { DirectClient } from '../../direct/client.types';

/**
 * `resources/subscribe` refuses what `resources/read` refuses, with the same error.
 *
 * It subscribed to any URI without looking it up, so a client could subscribe to (and learn the
 * change events of) a resource offered only to agents, or one unavailable in this runtime.
 */

function text(uri: string): ReadResourceResult {
  return { contents: [{ uri, text: `content of ${uri}` }] };
}

@Resource({ name: 'open-notes', uri: 'open://notes' })
class OpenNotes extends ResourceContext {
  async execute(uri: string) {
    return text(uri);
  }
}

@Resource({ name: 'agent-notes', uri: 'agent://notes', availableWhen: { surface: ['agent'] } })
class AgentNotes extends ResourceContext {
  async execute(uri: string) {
    return text(uri);
  }
}

@Resource({ name: 'edge-notes', uri: 'edge://notes', availableWhen: { runtime: ['edge'] } })
class EdgeNotes extends ResourceContext {
  async execute(uri: string) {
    return text(uri);
  }
}

@Resource({ name: 'admin-notes', uri: 'admin://notes', authorities: 'admin' })
class AdminNotes extends ResourceContext {
  async execute(uri: string) {
    return text(uri);
  }
}

@App({ id: 'notes', name: 'Notes', resources: [OpenNotes, AgentNotes, EdgeNotes] })
class NotesApp {}

@App({ id: 'admin', name: 'Admin', resources: [OpenNotes, AdminNotes] })
class AdminApp {}

/** What a caller learns from a refusal: its code and message. */
async function answerOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: string };
    return { code, message };
  }
}

describe('resources/subscribe applies what resources/read applies', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'resource-subscribe-availability', version: '1.0.0' },
      apps: [NotesApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it.each(['nothing://here', 'agent://notes', 'edge://notes'])(
    'refuses %s with the resources/read error',
    async (uri) => {
      const read = await answerOf(client.readResource(uri));
      const subscribe = await answerOf(client.subscribeResource(uri));

      expect(read).not.toBe('accepted');
      expect(subscribe).toEqual(read);
    },
  );

  it('still subscribes to a resource the caller may read', async () => {
    await expect(answerOf(client.subscribeResource('open://notes'))).resolves.toBe('accepted');
  });
});

describe('resources/subscribe applies the authorities resources/read applies', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'resource-subscribe-authorities', version: '1.0.0' },
      apps: [AdminApp],
      logging: { level: LogLevel.Off },
      authorities: { claimsMapping: { roles: 'roles' }, profiles: { admin: { roles: { any: ['admin'] } } } },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it('refuses a resource the caller may not read, with the resources/read error', async () => {
    const read = await answerOf(client.readResource('admin://notes'));
    const subscribe = await answerOf(client.subscribeResource('admin://notes'));

    expect(read).not.toBe('accepted');
    expect(subscribe).toEqual(read);
  });

  it('still subscribes to a resource with no authorities', async () => {
    await expect(answerOf(client.subscribeResource('open://notes'))).resolves.toBe('accepted');
  });
});

@Skill({ name: 'guide', description: 'How to work here', instructions: 'steps' })
class GuideSkill extends SkillContext {}

@Skill({ name: 'editing', description: 'How to edit', instructions: 'steps', authorities: 'admin' })
class EditingSkill extends SkillContext {}

const page = { template: '<p>page</p>' };

@Tool({ name: 'forecast', inputSchema: {}, ui: page })
class ForecastTool extends ToolContext {
  async execute() {
    return {};
  }
}

@Tool({ name: 'forecast_for_agents', inputSchema: {}, ui: page, availableWhen: { surface: ['agent'] } })
class ForecastForAgentsTool extends ToolContext {
  async execute() {
    return {};
  }
}

/** Its rule reads the arguments: no list shows it, and a call with the right ones runs. */
@Tool({
  name: 'forecast_of_city',
  inputSchema: {},
  ui: page,
  authorities: { attributes: { conditions: [{ path: 'input.city', op: 'eq', value: 'Oslo' }] } },
})
class ForecastOfCityTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({
  id: 'pages',
  name: 'Pages',
  tools: [ForecastTool, ForecastForAgentsTool, ForecastOfCityTool],
  skills: [GuideSkill, EditingSkill],
})
class PagesApp {}

describe('the page of a skill or of a tool', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'resource-pages', version: '1.0.0' },
      apps: [PagesApp],
      logging: { level: LogLevel.Off },
      authorities: { claimsMapping: { roles: 'roles' }, profiles: { admin: { roles: { any: ['admin'] } } } },
      skillsConfig: { enabled: true },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  /** The answers to a read of `uri` and to a subscription to it, without the name in it. */
  const answersOf = async (uri: string, name: string) =>
    JSON.stringify([
      await answerOf(client.readResource(uri)),
      await answerOf(client.subscribeResource(uri)),
    ]).replaceAll(name, '<name>');

  it('subscribes to a skill the caller may use, and to a file of it', async () => {
    await expect(answerOf(client.subscribeResource('skill://guide/SKILL.md'))).resolves.toBe('accepted');
    await expect(answerOf(client.subscribeResource('skill://guide/references/more.md'))).resolves.toBe('accepted');
  });

  it.each(['skill', 'SKILL'])(
    'answers %s:// for a skill the caller may not use as for one that does not exist, as -32602',
    async (scheme) => {
      const uri = (name: string) => `${scheme}://${name}/SKILL.md`;
      const missing = await answersOf(uri('no-such-skill'), 'no-such-skill');

      expect(missing).toContain('-32602');
      expect(missing).not.toContain('accepted');
      expect(await answersOf(uri('editing'), 'editing')).toBe(missing);
    },
  );

  it("answers a tool's page as an unknown one when the tool is not offered to the client", async () => {
    const uri = (name: string) => `ui://widget/${name}.html`;
    const missing = await answersOf(uri('no_such_tool'), 'no_such_tool');

    expect(missing).not.toContain('accepted');
    expect(await answersOf(uri('forecast_for_agents'), 'forecast_for_agents')).toBe(missing);
  });

  it.each(['forecast', 'forecast_of_city'])('serves the page of %s, which the client can call', async (name) => {
    await expect(answerOf(client.readResource(`ui://widget/${name}.html`))).resolves.toBe('accepted');
    await expect(answerOf(client.subscribeResource(`ui://widget/${name}.html`))).resolves.toBe('accepted');
  });
});
