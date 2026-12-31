/**
 * E2E: `skillsConfig.embeddings` ranks `frontmcp/skills/search` by meaning, so a query that shares no word with a skill finds
 * it. A model that can't be loaded is logged once and search ranks with TF-IDF.
 */
import { expect, test } from '@frontmcp/testing';

import { searchSkills } from './helpers/skills-protocol';

const SERVER = 'apps/e2e/demo-e2e-skills/src/main.embeddings.ts';
const PROJECT = 'demo-e2e-skills';

const idsOf = (result: Record<string, unknown>) =>
  (result as { skills: Array<{ id: string }> }).skills.map((s) => s.id);

test.describe('Skill search by embeddings E2E', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('finds a skill by meaning, for a query that shares no word with it', async ({ mcp }) => {
    expect(idsOf(await searchSkills(mcp, { query: 'bill the customer' }))).toEqual(['send-invoice']);
    expect(idsOf(await searchSkills(mcp, { query: 'release to the cluster' }))[0]).toBe('roll-out');
  });
});

test.describe('Skill search when the embedding model cannot be loaded E2E', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { EMBEDDINGS_OFFLINE: '1' } });

  test('logs it once and ranks by TF-IDF', async ({ mcp, server }) => {
    expect(idsOf(await searchSkills(mcp, { query: 'invoice' }))).toEqual(['send-invoice']);
    expect(idsOf(await searchSkills(mcp, { query: 'bill the customer' }))).toEqual([]);

    const logs = server.getLogs().join('\n');
    expect(logs.split('could not use embedding model "e2e/concepts"').length - 1).toBe(1);
  });
});
