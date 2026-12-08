/**
 * Changes to the skill catalog reach clients: a skill replaced at the same path with a new description sends
 * `notifications/resources/list_changed` and `resources/list` shows the new description, and `skills/list` pages
 * through every skill of a read-only external provider that caps each read at 100 skills.
 */
import { expect, test } from '@frontmcp/testing';

import { listSkills } from './helpers/skills-protocol';

const LIST_CHANGED = 'notifications/resources/list_changed';
const DYNAMIC_SKILL_MD = 'skill://dynamic-note/SKILL.md';

test.describe('A skill replaced at the same path', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
    env: { DYNAMIC_SKILL_TOOL: '1' },
  });

  test('sends resources/list_changed and lists the new description', async ({ mcp }) => {
    expect(await mcp.tools.call('set-dynamic-skill', { description: 'Write a short note' })).toBeSuccessful();
    const before = (await mcp.resources.list()).find((resource) => resource.uri === DYNAMIC_SKILL_MD);
    expect(before?.description).toBe('Write a short note');
    const seen = mcp.notifications.collect().received.filter(({ method }) => method === LIST_CHANGED).length;

    expect(await mcp.tools.call('set-dynamic-skill', { description: 'Write a long note' })).toBeSuccessful();

    const deadline = Date.now() + 10_000;
    while (mcp.notifications.collect().received.filter(({ method }) => method === LIST_CHANGED).length <= seen) {
      if (Date.now() > deadline) throw new Error(`no ${LIST_CHANGED} after the replacement`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const after = (await mcp.resources.list()).find((resource) => resource.uri === DYNAMIC_SKILL_MD);
    expect(after?.description).toBe('Write a long note');
  });
});

test.describe('A read-only external provider that caps its pages', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
    env: { CAPPED_SKILL_PROVIDER: '1' },
  });

  test('skills/list pages through all 120 of its skills', async ({ mcp }) => {
    const uris: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listSkills(mcp, cursor === undefined ? {} : { cursor });
      uris.push(...(page['skills'] as Array<{ uri: string }>).map((skill) => skill.uri));
      cursor = page['nextCursor'] as string | undefined;
    } while (cursor !== undefined);

    const catalog = uris.filter((uri) => uri.startsWith('skill://catalog-'));
    expect(catalog).toHaveLength(120);
    expect(catalog[119]).toBe('skill://catalog-119/SKILL.md');
  });
});
