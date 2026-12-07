// skillsConfig.audit records each search_skill and load_skill: the skills a search showed and the skill a load read,
// with the query only as a hash, in the same signed chain as the action records.
import { expect, test } from '@frontmcp/testing';

import { ProductionEnvironment } from './helpers/production-environment';

const environment = new ProductionEnvironment();

test.use({
  server: 'apps/e2e/demo-e2e-skilled-openapi/src/audit.main.ts',
  project: 'demo-e2e-skilled-openapi',
  publicMode: true,
  env: environment.env,
});
test.beforeAll(() => environment.start());
test.afterAll(() => environment.stop());

interface AuditRecord {
  phase: string;
  actionId: string;
  skillId: string;
  resultSkillIds?: string[];
  inputHash: string;
}

async function auditRecords(baseUrl: string, count: number): Promise<AuditRecord[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const records = (await (await fetch(`${baseUrl}/test/audit-records`)).json()) as AuditRecord[];
    if (records.length >= count || Date.now() > deadline) return records;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('records which skills search_skill showed and load_skill read, with the query only as a hash', async ({
  mcp,
  server,
}) => {
  const query = 'list the invoices of a customer';
  const search = await mcp.tools.call('search_skill', { query });
  expect(search).toBeSuccessful();
  const shown = search.json<{ skills: Array<{ skillId: string }> }>().skills.map((skill) => skill.skillId);
  expect(shown.length).toBeGreaterThan(0);
  expect(await mcp.tools.call('load_skill', { skillId: shown[0] })).toBeSuccessful();

  const records = await auditRecords(server.info.baseUrl, 2);

  expect(
    records.map(({ phase, actionId, skillId, resultSkillIds }) => ({ phase, actionId, skillId, resultSkillIds })),
  ).toEqual([
    { phase: 'skill-search', actionId: 'search_skill', skillId: '', resultSkillIds: shown },
    { phase: 'skill-load', actionId: 'load_skill', skillId: shown[0], resultSkillIds: undefined },
  ]);
  expect(JSON.stringify(records)).not.toContain(query);
});

test('records one load per skill a load_skill returned, and none for a call that failed', async ({ mcp, server }) => {
  const search = await mcp.tools.call('search_skill', { query: 'list the invoices of a customer' });
  const [skillId] = search.json<{ skills: Array<{ skillId: string }> }>().skills.map((skill) => skill.skillId);
  const before = (await auditRecords(server.info.baseUrl, 0)).length;

  expect(await mcp.tools.call('load_skill', { skillIds: [skillId, 'no-such-skill'] })).toBeError();
  expect(await mcp.tools.call('load_skill', { skillIds: [skillId, skillId] })).toBeSuccessful();

  const records = (await auditRecords(server.info.baseUrl, before + 1)).slice(before);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const settled = (await auditRecords(server.info.baseUrl, 0)).slice(before);

  expect(settled).toEqual(records);
  expect(settled.map(({ phase, skillId: loaded }) => ({ phase, skillId: loaded }))).toEqual([
    { phase: 'skill-load', skillId },
  ]);
});
