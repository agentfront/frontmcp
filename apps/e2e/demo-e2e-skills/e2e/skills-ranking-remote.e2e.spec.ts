/**
 * E2E: two behaviors of skills a client meets over HTTP.
 *
 * - `frontmcp/skills/search` orders results with the same score by `priority`, highest first, whatever their registration order.
 * - Instructions fetched from a `{ url }` lose the fetched SKILL.md's own front matter, as instructions read from a
 *   file do, so `frontmcp/skills/load` shows only the body.
 *
 * The fixture skills are registered only with `SKILLS_E2E_FIXTURES=1`; the remote SKILL.md is served by a fixture
 * HTTP server this spec starts.
 */
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { loadSkills, searchSkills } from './helpers/skills-protocol';

const REMOTE_SKILL_MD = [
  '---',
  'name: remote-fetched-name',
  'description: The fetched copy describes itself',
  '---',
  '',
  '# Remote runbook',
  '',
  'Check the queue depth, then drain it.',
].join('\n');

describe('skills ranking and fetched instructions E2E', () => {
  let fixture: http.Server;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      if (req.url === '/runbooks/SKILL.md') {
        res.writeHead(200, { 'content-type': 'text/markdown' });
        res.end(REMOTE_SKILL_MD);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    const remoteUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/runbooks/SKILL.md`;

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-skills/src/main.ts',
      project: 'demo-e2e-skills',
      env: { SKILLS_E2E_FIXTURES: '1', SKILLS_E2E_REMOTE_SKILL_URL: remoteUrl },
      startupTimeout: 60000,
      debug: false,
    });
    client = await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect();
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await new Promise<void>((resolve) => (fixture ? fixture.close(() => resolve()) : resolve()));
  });

  it('puts the higher priority first among results of the same score', async () => {
    const result = (await searchSkills(client, { query: 'rotate vault signing keypairs' })) as {
      skills: Array<{ id: string; score: number }>;
    };

    const twins = result.skills.filter((skill) => skill.id.startsWith('rotate-keypairs-'));
    expect(twins.map((skill) => skill.id)).toEqual(['rotate-keypairs-north', 'rotate-keypairs-south']);
    expect(twins[0].score).toBe(twins[1].score);
  });

  it("loads instructions fetched from a URL without the fetched file's front matter", async () => {
    const result = (await loadSkills(client, { skillIds: ['remote-runbook'] })) as {
      skills: Array<{ id: string; instructions?: string; formattedContent: string }>;
    };

    const skill = result.skills.find((candidate) => candidate.id === 'remote-runbook');
    expect(skill).toBeDefined();
    expect(skill?.instructions).toContain('# Remote runbook');
    expect(skill?.instructions).toContain('Check the queue depth, then drain it.');
    expect(skill?.instructions).not.toContain('remote-fetched-name');
    expect(skill?.instructions).not.toMatch(/^---/m);
    expect(skill?.formattedContent).not.toContain('remote-fetched-name');
  });
});
