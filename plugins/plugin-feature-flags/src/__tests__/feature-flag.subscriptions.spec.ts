/** `resources/subscribe` and the updates it brings follow the flag of the resource, as `resources/read` does. */
import 'reflect-metadata';

import {
  App,
  connect,
  LogLevel,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  ToolContext,
  type DirectClient,
} from '@frontmcp/sdk';

import FeatureFlagPlugin from '../feature-flag.plugin';

const flags: Record<string, boolean> = {};

const plugin = FeatureFlagPlugin.init({
  adapter: 'custom',
  adapterInstance: {
    isEnabled: async (key: string) => flags[key],
    getVariant: async (key: string) => ({ name: String(flags[key]), value: flags[key], enabled: flags[key] }),
    evaluateFlags: async (keys: string[]) => new Map(keys.map((key) => [key, flags[key]])),
  },
});

@Resource({ name: 'roadmap', uri: 'plans://roadmap', featureFlag: 'planning' })
class RoadmapResource extends ResourceContext {
  async execute() {
    return 'roadmap';
  }
}

@ResourceTemplate({ name: 'team-plan', uriTemplate: 'plans://teams/{team}', featureFlag: 'planning' })
class TeamPlanTemplate extends ResourceContext<{ team: string }> {
  async execute() {
    return 'team plan';
  }
}

@Resource({ name: 'calendar', uri: 'plans://calendar' })
class CalendarResource extends ResourceContext {
  async execute() {
    return 'calendar';
  }
}

@Tool({ name: 'edit_plans', inputSchema: {} })
class EditPlansTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated('plans://roadmap');
    this.notifyResourceUpdated('plans://calendar');
    return { edited: true };
  }
}

@App({
  id: 'plans',
  name: 'Plans',
  plugins: [plugin],
  tools: [EditPlansTool],
  resources: [RoadmapResource, TeamPlanTemplate, CalendarResource],
})
class PlansApp {}

describe('FeatureFlagPlugin on resources/subscribe', () => {
  let client: DirectClient;

  beforeEach(async () => {
    flags['planning'] = true;
    client = await connect({
      info: { name: 'feature-flag-subscriptions', version: '1.0.0' },
      apps: [PlansApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(() => client.close());

  /**
   * The URIs a session subscribed to the calendar is told of. Each update is checked on its own, so the plans are edited
   * twice: by the second update of the calendar, the first one of the roadmap was sent, if it is.
   */
  async function toldOfEdits(): Promise<string[]> {
    const told = new Set<string>();
    let calendarTold: () => void = () => undefined;
    const stop = client.onResourceUpdated((uri) => {
      told.add(uri);
      if (uri === 'plans://calendar') calendarTold();
    });
    for (let edit = 0; edit < 2; edit++) {
      const updated = new Promise<void>((resolve) => (calendarTold = resolve));
      await client.callTool('edit_plans', {});
      await updated;
    }
    stop();
    return [...told].sort();
  }

  it('subscribes to a resource and a template whose flag is on, and sends their updates', async () => {
    await client.subscribeResource('plans://roadmap');
    await client.subscribeResource('plans://teams/web');
    await client.subscribeResource('plans://calendar');

    expect(await toldOfEdits()).toEqual(['plans://calendar', 'plans://roadmap']);
  });

  it.each(['plans://roadmap', 'plans://teams/web'])(
    'answers FEATURE_FLAG_DISABLED for %s while its flag is off',
    async (uri) => {
      flags['planning'] = false;

      await expect(client.subscribeResource(uri)).rejects.toMatchObject({
        data: { code: 'FEATURE_FLAG_DISABLED', remedy: { say: expect.stringContaining('"planning"') } },
      });
    },
  );

  it('pauses the updates of a subscription while the flag is off, and goes on once it is on again', async () => {
    await client.subscribeResource('plans://roadmap');
    await client.subscribeResource('plans://calendar');

    flags['planning'] = false;
    expect(await toldOfEdits()).toEqual(['plans://calendar']);

    flags['planning'] = true;
    expect(await toldOfEdits()).toEqual(['plans://calendar', 'plans://roadmap']);
  });
});
