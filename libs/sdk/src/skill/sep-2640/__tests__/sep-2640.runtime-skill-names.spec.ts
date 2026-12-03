/**
 * A skill registered at runtime whose name breaks the Agent Skills rules (a Skilled OpenAPI bundle's
 * `Pet catalog`) is published under a name derived from its id, so its SEP-2640 entry is valid. Its
 * old name-form and id-form URIs still read, as deprecated aliases that are never listed.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, Skill, type SkillContent } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { parseSkillMdFrontmatter } from '../../skill-md-parser';
import { agentSkillNameFrom, freeAgentSkillName, isAgentSkillName } from '../sep-2640.skill-name';

@Skill({ name: 'orders', description: 'Declared at startup', instructions: 'Manage orders.' })
class OrdersSkill {}

@App({ id: 'desk', name: 'Desk', skills: [OrdersSkill] })
class DeskApp {}

const content = (id: string, name: string, description = `${name} skill`): SkillContent => ({
  id,
  name,
  description,
  instructions: `Use ${name}.`,
  tools: [],
});

type Entry = { id: string; name: string; uri: string; frontmatter: Record<string, unknown> };

describe('skills registered at runtime under names the Agent Skills rules refuse', () => {
  let server: TestFetchServer;
  let scope: Scope;
  let client: RawSessionClient;
  let close: () => Promise<void>;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    server = await createTestFetchServer({ info: { name: 'runtime-names', version: '1.0.0' }, apps: [DeskApp] });
    scope = server.instance.getScopes()[0] as Scope;
    warn = jest.spyOn(scope.logger, 'warn');
    await scope.skills.registerSkillContent(content('Pet_Catalog', 'Pet catalog'));
    await scope.skills.registerSkillContent(content('Orders', 'Orders'));
    await scope.skills.registerSkillContent(content('late-skill', 'late-skill'));
    const inMemory = await createInMemoryServer(scope);
    client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await scope.dispose();
  });

  async function readText(uri: string): Promise<string | undefined> {
    const reply = await client.request('resources/read', { uri });
    return (reply.result?.['contents'] as Array<{ text?: string }> | undefined)?.[0]?.text;
  }

  it('publishes each under a name derived from its id, free of other skills, and keeps a valid name as it is', async () => {
    const reply = await client.request('skills/list', {});
    const entries = reply.result?.['skills'] as Entry[];

    expect(entries.map(({ id, name, uri }) => ({ id, name, uri }))).toEqual(
      expect.arrayContaining([
        { id: 'Pet_Catalog', name: 'Pet catalog', uri: 'skill://pet-catalog/SKILL.md' },
        { id: 'Orders', name: 'Orders', uri: 'skill://orders-2/SKILL.md' },
        { id: 'late-skill', name: 'late-skill', uri: 'skill://late-skill/SKILL.md' },
        { id: 'orders', name: 'orders', uri: 'skill://orders/SKILL.md' },
      ]),
    );
    for (const entry of entries) {
      const published = entry.uri.slice('skill://'.length, -'/SKILL.md'.length);
      expect(entry.frontmatter['name']).toBe(published);
      expect(parseSkillMdFrontmatter((await readText(entry.uri)) ?? '').frontmatter).toEqual(entry.frontmatter);
    }
  });

  it('lists the published URIs in resources/list, and no alias', async () => {
    const reply = await client.request('resources/list', {});
    const uris = (reply.result?.['resources'] as Array<{ uri: string }>).map((resource) => resource.uri);

    expect(uris).toEqual(expect.arrayContaining(['skill://pet-catalog/SKILL.md', 'skill://orders-2/SKILL.md']));
    expect(uris).not.toContain('skill://Pet%20catalog/SKILL.md');
    expect(uris).not.toContain('skill://Pet_Catalog/SKILL.md');
  });

  it('still reads the old name-form and id-form URIs, serving the SKILL.md they served before', async () => {
    for (const alias of ['skill://Pet%20catalog/SKILL.md', 'skill://Pet_Catalog/SKILL.md']) {
      const text = await readText(alias);
      expect(parseSkillMdFrontmatter(text ?? '').frontmatter['name']).toBe('Pet catalog');
    }
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual(
      expect.arrayContaining([expect.stringContaining('is a deprecated alias of skill://pet-catalog/')]),
    );
  });

  it('answers skills/get on an alias with invalid params', async () => {
    const reply = await client.request('skills/get', { uri: 'skill://Pet%20catalog/SKILL.md' });

    expect(reply.error?.code).toBe(-32602);
  });

  it('warns once per skill that it is published under another name, naming its old URIs', async () => {
    await scope.skills.registerSkillContent(content('Pet_Catalog', 'Pet catalog', 'Updated'));
    const warnings = warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('"Pet catalog"'));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('published at skill://pet-catalog/SKILL.md');
    expect(warnings[0]).toContain('skill://Pet%20catalog/SKILL.md and skill://Pet_Catalog/SKILL.md still read');
    expect((await client.request('skills/get', { uri: 'skill://pet-catalog/SKILL.md' })).result).toMatchObject({
      skill: { description: 'Updated' },
    });
  });
});

describe('Agent Skills names', () => {
  it.each([
    ['invoices', true],
    ['pet-catalog', true],
    ['Pet catalog', false],
    ['double--hyphen', false],
    ['-leading', false],
    ['a'.repeat(65), false],
  ])('%s follows the rules: %s', (name, valid) => {
    expect(isAgentSkillName(name)).toBe(valid);
  });

  it.each([
    ['Pet_Catalog.v2', 'pet-catalog-v2'],
    ['__Billing__', 'billing'],
    ['***', 'skill'],
    ['a'.repeat(63) + '_b', 'a'.repeat(63)],
  ])('derives %s as %s', (id, name) => {
    expect(agentSkillNameFrom(id)).toBe(name);
    expect(isAgentSkillName(agentSkillNameFrom(id))).toBe(true);
  });

  it('suffixes a taken name, within the length limit', () => {
    expect(freeAgentSkillName('orders', new Set(['orders', 'orders-2']))).toBe('orders-3');
    expect(freeAgentSkillName('a'.repeat(64), new Set(['a'.repeat(64)]))).toBe(`${'a'.repeat(62)}-2`);
  });
});
