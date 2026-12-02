/**
 * The draft Skills surface SEP-2640 replaced keeps working in 1.x, and each part says once per process,
 * when first used, that 2.0 removes it.
 */
import 'reflect-metadata';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, Skill } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { SKILLS_ENTRY_IN_2 } from '../sep-2640.deprecations';

@Skill({ name: 'review-pr', description: 'Review a pull request', instructions: 'Read the diff.' })
class ReviewPrSkill {}

@App({ id: 'desk', name: 'Desk', skills: [ReviewPrSkill] })
class DeskApp {}

describe('deprecated parts of the draft Skills surface', () => {
  let scope: Scope;
  let client: RawSessionClient;
  let close: () => Promise<void>;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    const server = await createTestFetchServer({ info: { name: 'deprecations', version: '1.0.0' }, apps: [DeskApp] });
    scope = server.instance.getScopes()[0] as Scope;
    warn = jest.spyOn(scope.logger, 'warn');
    const inMemory = await createInMemoryServer(scope);
    client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await scope.dispose();
  });

  const warningsAbout = (text: string) =>
    warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(text));

  it('says nothing for skills/list without legacy params', async () => {
    await client.request('skills/list', {});
    const first = await client.request('skills/list', { cursor: undefined });

    expect(first.result?.['skills']).toHaveLength(1);
    expect(warningsAbout('skills/list params')).toEqual([]);
  });

  it('keeps the legacy skills/list params working, and warns once that 2.0 removes them', async () => {
    const paged = await client.request('skills/list', { offset: 0, limit: 1, sortBy: 'name' });
    await client.request('skills/list', { includeHidden: true });

    expect(paged.result).toMatchObject({ total: 1, hasMore: false });
    expect(warningsAbout('skills/list params')).toEqual([expect.stringContaining(SKILLS_ENTRY_IN_2)]);
  });

  it('warns once, with the first skill registered at runtime, that 2.0 stops sending notifications/skills/list_changed', async () => {
    for (const id of ['late-one', 'late-two']) {
      await scope.skills.registerSkillContent({ id, name: id, description: id, instructions: 'Go.', tools: [] });
    }

    expect(warningsAbout('notifications/skills/list_changed')).toEqual([expect.stringContaining(SKILLS_ENTRY_IN_2)]);
  });

  it('keeps serving skill://index.json, and warns once that 2.0 removes it', async () => {
    const first = await client.request('resources/read', { uri: 'skill://index.json' });
    await client.request('resources/read', { uri: 'skill://index.json' });

    expect(JSON.stringify(first.result)).toContain('skill://review-pr/SKILL.md');
    expect(warningsAbout('skill://index.json is deprecated')).toHaveLength(1);
  });
});
