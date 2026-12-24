/**
 * A skill whose content could not be loaded at startup is loaded by the first request that needs it, once for all
 * callers. On Node's AsyncLocalStorage and on the browser async context.
 */
import 'reflect-metadata';

import { App, LogLevel, Skill, SkillContext } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const readDocs = jest.fn<string, []>();

@Skill({ name: 'greeting', description: 'How to greet', instructions: 'Say hello' })
class GreetingSkill extends SkillContext {
  override async loadInstructions() {
    return readDocs();
  }
}

@Skill({ name: 'farewell', description: 'How to part', instructions: 'Say goodbye' })
class FarewellSkill extends SkillContext {
  override async build() {
    const instructions = readDocs();
    return { ...(await super.build()), instructions };
  }
}

@App({ id: 'manners', name: 'Manners', skills: [GreetingSkill, FarewellSkill] })
class MannersApp {}

export function describeSkillLoadRequests(runtime: string): void {
  describe(`a skill that is loaded after the server started (${runtime})`, () => {
    let server: DirectMcpServer;

    beforeEach(async () => {
      readDocs.mockImplementation(() => {
        throw new Error('the docs are down');
      });
      server = await FrontMcpInstance.createDirect({
        info: { name: 'manners', version: '1.0.0' },
        apps: [MannersApp],
        logging: { level: LogLevel.Off },
      });
      readDocs.mockReset().mockReturnValue('Smile first');
    });

    afterEach(() => server.dispose());

    it.each(['greeting', 'farewell'])('is loaded once for all callers: %s', async (name) => {
      for (const sub of ['ada', 'ben']) {
        const { contents } = await server.readResource(`skill://${name}/SKILL.md`, { authContext: { user: { sub } } });
        expect(JSON.stringify(contents)).toContain('Smile first');
      }

      expect(readDocs).toHaveBeenCalledTimes(1);
    });
  });
}
