/**
 * skills/get, skills/list and resources/directory/read run through hookable flows: a server plugin's
 * `skills:get` hook refuses one skill, and the other methods still answer.
 */
import { expect, test } from '@frontmcp/testing';

let nextRequestId = 1;

test.describe('Skills flow hooks E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
    env: { SKILL_POLICY_PLUGIN: '1' },
  });

  async function rawRequest(
    mcp: { raw: { request: (message: object) => Promise<unknown> } },
    method: string,
    params: object,
  ) {
    return (await mcp.raw.request({ jsonrpc: '2.0' as const, id: nextRequestId++, method, params })) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string; data?: Record<string, unknown> };
    };
  }

  test('answers the skill a skills:get hook refuses with the hook error', async ({ mcp }) => {
    const refused = await rawRequest(mcp, 'skills/get', { uri: 'skill://review-pr/SKILL.md' });

    expect(refused.error).toMatchObject({
      code: -32003,
      data: expect.objectContaining({ code: 'SKILL_POLICY_REFUSED' }),
    });
    expect(refused.error?.message).toContain('The skill policy refuses review-pr');
  });

  test('serves skills/get for a skill the hook lets through', async ({ mcp }) => {
    const served = await rawRequest(mcp, 'skills/get', { uri: 'skill://deploy-app/SKILL.md' });

    expect((served.result?.['skill'] as { uri: string }).uri).toBe('skill://deploy-app/SKILL.md');
  });

  test('still lists skills and reads a skill directory through their flows', async ({ mcp }) => {
    const listed = await rawRequest(mcp, 'skills/list', {});
    const directory = await rawRequest(mcp, 'resources/directory/read', { uri: 'skill://review-pr/' });

    expect((listed.result?.['skills'] as Array<{ uri: string }>).map((skill) => skill.uri)).toContain(
      'skill://review-pr/SKILL.md',
    );
    expect((directory.result?.['resources'] as Array<{ uri: string }>).map((child) => child.uri)).toContain(
      'skill://review-pr/SKILL.md',
    );
  });
});
