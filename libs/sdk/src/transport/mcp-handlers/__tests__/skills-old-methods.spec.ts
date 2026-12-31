/** FrontMCP's own skill methods have a prefix of their own, and answer to their names of 1.x with one warning. */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, Skill } from '../../../common';
import type { Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../in-memory-server';

@Skill({ name: 'refunds', description: 'Refund an order', instructions: 'Check the limit first.' })
class RefundsSkill {}

@App({ id: 'desk', name: 'Desk', skills: [RefundsSkill] })
class DeskApp {}

describe('the skill methods of FrontMCP', () => {
  let server: TestFetchServer;
  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp] });
  });
  afterAll(() => disposeServers([server]));

  it('answer to both names on each protocol revision, and warn once of an old one', async () => {
    const scope = server.instance.getScopes()[0] as Scope;
    const warned: string[] = [];
    const loggers = jest.spyOn(Object.getPrototypeOf(scope.logger), 'warn');
    loggers.mockImplementation((message) => void warned.push(String(message)));
    const inMemory = await createInMemoryServer(scope);
    const session = new RawSessionClient(inMemory.clientTransport);
    await session.initialize();
    const ask = {
      session: async (method: string, params: Record<string, unknown>) => session.request(method, params),
      stateless: async (method: string, params: Record<string, unknown>) =>
        (await rpc20260728(server.handler, method, params)).message,
    };

    for (const request of Object.values(ask)) {
      for (const prefix of ['frontmcp/', '']) {
        const found = await request(`${prefix}skills/search`, { query: 'refund' });
        expect(found.result?.['skills']).toEqual([expect.objectContaining({ id: 'refunds' })]);
        const loaded = await request(`${prefix}skills/load`, { skillIds: ['refunds'] });
        expect(loaded.result?.['skills']).toEqual([expect.objectContaining({ id: 'refunds' })]);
      }
    }
    expect(warned.filter((message) => message.includes('are now frontmcp/skills/search'))).toHaveLength(1);
    loggers.mockRestore();
    await inMemory.close();
  });
});
