/**
 * E2E Tests for SEP-2640 `skill://` MCP Resources
 *
 * Tests the resource-based skill access via the singular `skill://` URI scheme:
 * - skills/list                       — each skill's SEP-2640 entry (`uri`, `frontmatter`, `resources`)
 * - skill://{skillPath}/SKILL.md      — raw SKILL.md (frontmatter + body)
 * - skill://{skillPath}/{filePath}    — any file inside the skill directory
 * - Auto-complete for skill paths
 * - The annotations of each SKILL.md resource in resources/list (`skillsConfig.resourceAnnotations`)
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

import { expect, test, type Resource } from '@frontmcp/testing';

import { listSkills, type JsonRpcRequest, type JsonRpcResponse } from './helpers/skills-protocol';

interface CompletionPayload {
  completion?: { values: string[]; total?: number; hasMore?: boolean };
}

let nextRequestId = 1000;

function extractResourceText(result: unknown): string {
  const raw = result as { raw?: { contents?: Array<{ text?: string }> } };
  const text = raw?.raw?.contents?.[0]?.text;
  if (!text) throw new Error('No text content in resource result');
  return text;
}

async function requestCompletion(
  mcp: { raw: { request: (msg: JsonRpcRequest) => Promise<JsonRpcResponse> } },
  uri: string,
  argName: string,
  argValue: string,
): Promise<{ values: string[]; total?: number; hasMore?: boolean }> {
  const response = await mcp.raw.request({
    jsonrpc: '2.0' as const,
    id: nextRequestId++,
    method: 'completion/complete',
    params: {
      ref: { type: 'ref/resource', uri },
      argument: { name: argName, value: argValue },
    },
  });

  if (response.error) {
    throw new Error(`Completion error: ${JSON.stringify(response.error)}`);
  }

  const completionResult = response.result as CompletionPayload | undefined;
  if (!completionResult?.completion || !Array.isArray(completionResult.completion.values)) {
    throw new Error(`Malformed completion response: ${JSON.stringify(response)}`);
  }
  return completionResult.completion;
}

interface ListedSkill {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }>;
}

async function listedSkills(mcp: Parameters<typeof listSkills>[0]): Promise<ListedSkill[]> {
  return (await listSkills(mcp)).skills as ListedSkill[];
}

async function listSkillMdResources(mcp: { resources: { list(): Promise<Resource[]> } }): Promise<Resource[]> {
  const skillMds = (await mcp.resources.list()).filter((resource) => resource.uri.endsWith('/SKILL.md'));
  expect(skillMds.length).toBeGreaterThan(0);
  return skillMds;
}

test.describe('SEP-2640 Skills Resources E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
  });

  test.describe('Resource Template Discovery', () => {
    test('should list skill:// resource templates', async ({ mcp }) => {
      const templates = await mcp.resources.listTemplates();
      const uriTemplates = templates.map((t: { uriTemplate: string }) => t.uriTemplate);

      expect(uriTemplates).toContain('skill://{+skillPath}/SKILL.md');
      expect(uriTemplates).toContain('skill://{+skillPath}/{+filePath}');
    });

    test('should list no skill://index.json resource', async ({ mcp }) => {
      const resources = await mcp.resources.list();
      const uris = resources.map((r: { uri: string }) => r.uri);
      expect(uris).not.toContain('skill://index.json');
    });
  });

  test.describe('initialize instructions', () => {
    test('point clients at skills/list and at no skill:// URI', async ({ mcp }) => {
      expect(mcp.instructions).toContain('`skills/list`');
      expect(mcp.instructions).not.toMatch(/skills?:\/\//);
    });

    test('default to one line that counts the skills instead of listing them', async ({ mcp }) => {
      const skills = await listedSkills(mcp);

      expect(mcp.instructions).toBe(
        `This server has ${skills.length} skills: the \`skills/list\` request gives each skill's \`SKILL.md\` URI.`,
      );
    });
  });

  test.describe('SKILL.md annotations in resources/list', () => {
    test('carry the assistant audience and no numeric annotation by default', async ({ mcp }) => {
      for (const resource of await listSkillMdResources(mcp)) {
        expect(resource.annotations?.audience).toEqual(['assistant']);
        expect(Object.values(resource.annotations ?? {}).filter((value) => typeof value === 'number')).toEqual([]);
      }
    });
  });

  test.describe('skills/list', () => {
    test('lists each skill as its SEP-2640 entry alone', async ({ mcp }) => {
      const result = await listSkills(mcp);
      const skills = result.skills as ListedSkill[];
      const names = skills.map((skill) => skill.frontmatter.name);

      expect(result).not.toHaveProperty('total');
      expect(Object.keys(skills[0]).sort()).toEqual(['frontmatter', 'resources', 'uri']);
      expect(names).toEqual(expect.arrayContaining(['review-pr', 'deploy-app', 'notify-team', 'mcp-only-workflow']));
      expect(skills.find((skill) => skill.frontmatter.name === 'review-pr')?.uri).toBe('skill://review-pr/SKILL.md');
    });

    test('should not include http-only or hidden skills', async ({ mcp }) => {
      const names = (await listedSkills(mcp)).map((skill) => skill.frontmatter.name);
      expect(names).not.toContain('http-only-workflow');
      expect(names).not.toContain('hidden-internal');
    });

    test('serves no skill://index.json, answering -32602', async ({ mcp }) => {
      const response = await mcp.raw.request({
        jsonrpc: '2.0' as const,
        id: nextRequestId++,
        method: 'resources/read',
        params: { uri: 'skill://index.json' },
      });
      expect(response.error?.code).toBe(-32602);
    });
  });

  test.describe('skill://{skillPath}/SKILL.md', () => {
    test('should return raw SKILL.md (frontmatter + body)', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://review-pr/SKILL.md');
      expect(result).toBeSuccessful();

      const text = extractResourceText(result);
      // SEP-2640 mandates raw frontmatter + body, not formatted-for-LLM markdown
      expect(text.startsWith('---\n')).toBe(true);
      expect(text).toContain('name: review-pr');
      expect(text).toContain('description:');
      expect(text).toContain('PR Review Process');
    });

    test('should return raw SKILL.md for nested deploy-app', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://deploy-app/SKILL.md');
      expect(result).toBeSuccessful();

      const text = extractResourceText(result);
      expect(text).toContain('name: deploy-app');
    });

    test('should return mcp-only skill', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://mcp-only-workflow/SKILL.md');
      expect(result).toBeSuccessful();

      const text = extractResourceText(result);
      expect(text).toContain('name: mcp-only-workflow');
    });

    test('should fail for non-existent skill', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://nonexistent-skill-xyz/SKILL.md');
      expect(result).toBeError();
      expect(result.error?.message).toMatch(/not found/i);
    });

    test('should fail for http-only skill', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://http-only-workflow/SKILL.md');
      expect(result).toBeError();
    });

    test('should take a subscription to a skill MCP serves, and none to an http-only one', async ({ mcp }) => {
      const subscribe = (name: string) =>
        mcp.raw.request({
          jsonrpc: '2.0' as const,
          id: nextRequestId++,
          method: 'resources/subscribe',
          params: { uri: `skill://${name}/SKILL.md` },
        });

      expect((await subscribe('mcp-only-workflow')).error).toBeUndefined();
      expect((await subscribe('http-only-workflow')).error?.code).toBe(-32602);
    });
  });

  test.describe('skill://{skillPath}/{filePath} — sub-files', () => {
    test('should read a reference file', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://docs-skill/references/getting-started.md');
      expect(result).toBeSuccessful();

      const text = extractResourceText(result);
      expect(text).toContain('Getting Started');
      expect(text).toContain('Prerequisites');
    });

    test('should read an example file', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://docs-skill/examples/basic-setup.md');
      expect(result).toBeSuccessful();

      const text = extractResourceText(result);
      expect(text).toContain('Basic Setup');
    });

    test('should return error for missing sub-file', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://docs-skill/references/nonexistent.md');
      expect(result).toBeError();
    });

    test('should reject path traversal attempts', async ({ mcp }) => {
      const result = await mcp.resources.read('skill://docs-skill/../../etc/passwd');
      expect(result).toBeError();
    });

    test('should reject percent-encoded traversal attempts', async ({ mcp }) => {
      // Without decode-before-split, `references%2F..%2FSKILL.md` survives
      // the literal `..` and `SKILL.md` guards because it stays a single
      // segment until decoding, then turns into `references/../SKILL.md`.
      const result = await mcp.resources.read('skill://docs-skill/references%2F..%2FSKILL.md');
      expect(result).toBeError();
    });
  });

  test.describe('Auto-Complete', () => {
    test('should complete skillPath with empty prefix', async ({ mcp }) => {
      const result = await requestCompletion(mcp, 'skill://{+skillPath}/SKILL.md', 'skillPath', '');
      expect(result.values).toBeDefined();
      expect(result.values.length).toBeGreaterThan(0);
      expect(result.values).toContain('review-pr');
      expect(result.values).toContain('deploy-app');
    });

    test('should complete skillPath with partial prefix', async ({ mcp }) => {
      const result = await requestCompletion(mcp, 'skill://{+skillPath}/SKILL.md', 'skillPath', 'review');
      expect(result.values).toContain('review-pr');
      expect(result.values).not.toContain('deploy-app');
    });

    test('should not include http-only skills in completions', async ({ mcp }) => {
      const result = await requestCompletion(mcp, 'skill://{+skillPath}/SKILL.md', 'skillPath', '');
      expect(result.values).not.toContain('http-only-workflow');
    });

    test('should not include hidden skills in completions', async ({ mcp }) => {
      const result = await requestCompletion(mcp, 'skill://{+skillPath}/SKILL.md', 'skillPath', '');
      expect(result.values).not.toContain('hidden-internal');
    });
  });

  test.describe('Concurrent Access', () => {
    test('should handle concurrent resource reads', async ({ mcp }) => {
      const [reviewPr, deployApp] = await Promise.all([
        mcp.resources.read('skill://review-pr/SKILL.md'),
        mcp.resources.read('skill://deploy-app/SKILL.md'),
      ]);

      expect(reviewPr).toBeSuccessful();
      expect(deployApp).toBeSuccessful();
    });
  });
});

test.describe("SEP-2640 Skills Resources E2E with resourceAnnotations: 'full'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
    env: { SKILLS_RESOURCE_ANNOTATIONS: 'full' },
  });

  test('bring back priority 0.8 on every SKILL.md resource', async ({ mcp }) => {
    for (const resource of await listSkillMdResources(mcp)) {
      expect(resource.annotations).toMatchObject({ audience: ['assistant'], priority: 0.8 });
    }
  });
});

test.describe('A skillDir() skill served byte-for-byte', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-skills/src/main.ts',
    project: 'demo-e2e-skills',
    publicMode: true,
    env: { SKILL_DIR_FIXTURE: '1' },
  });

  const fixtureDir = resolve(__dirname, '../src/apps/skills/skills/release-notes');

  test('reads SKILL.md and a reference as the files on disk', async ({ mcp }) => {
    const skillMd = extractResourceText(await mcp.resources.read('skill://release-notes/SKILL.md'));
    const checklist = extractResourceText(await mcp.resources.read('skill://release-notes/references/checklist.md'));

    expect(skillMd).toBe(readFileSync(resolve(fixtureDir, 'SKILL.md'), 'utf-8'));
    expect(checklist).toBe(readFileSync(resolve(fixtureDir, 'references/checklist.md'), 'utf-8'));
  });

  test("renders a skill registered from its own file, not the SKILL.md next to it, and serves none of that folder's files", async ({
    mcp,
  }) => {
    const skillMd = extractResourceText(await mcp.resources.read('skill://digest/SKILL.md'));

    expect(skillMd).toContain('name: digest');
    expect(skillMd).toContain('Write the weekly digest.');
    expect(skillMd).not.toContain('# Release notes');
    expect(await mcp.resources.read('skill://digest/references/checklist.md')).toBeError();
  });

  test('lists the frontmatter of the file in skills/list', async ({ mcp }) => {
    const entry = (await listedSkills(mcp)).find((skill) => skill.uri === 'skill://release-notes/SKILL.md');

    expect(entry?.frontmatter).toEqual({
      name: 'release-notes',
      description: 'Write the release notes for a version',
      license: 'MIT',
      metadata: { owner: 'docs' },
    });
  });
});
