/**
 * 2.0 serves only the MCP Skills extension (SEP-2640): the draft surface it replaced is gone, and a skill:// URI
 * that serves nothing the caller may read answers -32602 on every protocol revision.
 */
import 'reflect-metadata';

import type { JSONRPCMessage } from '@frontmcp/protocol';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, Skill } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';

@Skill({ name: 'review-pr', description: 'Review a pull request', instructions: 'Read the diff.' })
class ReviewPrSkill {}

@Skill({
  id: 'ops_runbook',
  name: 'ops-runbook',
  description: 'Hidden runbook',
  instructions: 'Restart.',
  hideFromDiscovery: true,
})
class OpsRunbookSkill {}

@App({ id: 'desk', name: 'Desk', skills: [ReviewPrSkill, OpsRunbookSkill] })
class DeskApp {}

describe('the 2.0 Skills surface', () => {
  let scope: Scope;
  let client: RawSessionClient;
  let close: () => Promise<void>;
  let initializeResult: Record<string, unknown> | undefined;
  const notifications: string[] = [];

  beforeAll(async () => {
    const server = await createTestFetchServer({ info: { name: 'final-surface', version: '1.0.0' }, apps: [DeskApp] });
    scope = server.instance.getScopes()[0] as Scope;
    const inMemory = await createInMemoryServer(scope);
    client = new RawSessionClient(inMemory.clientTransport);
    const answerReplies = inMemory.clientTransport.onmessage;
    inMemory.clientTransport.onmessage = (message: JSONRPCMessage) => {
      if (!('id' in message) && 'method' in message) notifications.push(message.method);
      answerReplies?.(message);
    };
    initializeResult = (await client.initialize()).result;
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await scope.dispose();
  });

  it('declares the extension under extensions only', () => {
    const capabilities = initializeResult?.['capabilities'] as Record<string, Record<string, unknown> | undefined>;

    expect(capabilities['extensions']?.['io.modelcontextprotocol/skills']).toEqual({ directoryRead: true });
    expect(capabilities['experimental']?.['io.modelcontextprotocol/skills']).toBeUndefined();
  });

  it('lists each skill as its SEP-2640 entry alone, and ignores the removed params', async () => {
    const reply = await client.request('skills/list', { offset: 5, limit: 1, includeHidden: true });

    expect(reply.result).not.toHaveProperty('total');
    expect(reply.result).not.toHaveProperty('hasMore');
    expect(reply.result?.['skills']).toEqual([
      { uri: 'skill://review-pr/SKILL.md', frontmatter: expect.any(Object), resources: expect.any(Array) },
    ]);
  });

  it('answers skills/get with the entry alone', async () => {
    const reply = await client.request('skills/get', { uri: 'skill://ops-runbook/SKILL.md' });

    expect(Object.keys(reply.result?.['skill'] as object).sort()).toEqual(['frontmatter', 'resources', 'uri']);
  });

  it('serves no skill://index.json, and lists no skill resource with the draft _meta key', async () => {
    const index = await client.request('resources/read', { uri: 'skill://index.json' });
    const listed = await client.request('resources/list', {});

    expect(index.error).toMatchObject({ code: -32602, data: expect.objectContaining({ code: 'RESOURCE_NOT_FOUND' }) });
    expect(JSON.stringify(listed.result)).not.toContain('io.modelcontextprotocol.skills/path');
    expect(JSON.stringify(listed.result)).not.toContain('skill://index.json');
  });

  it('reads a skill at its published URI only, not at its id', async () => {
    const byPath = await client.request('resources/read', { uri: 'skill://ops-runbook/SKILL.md' });
    const byId = await client.request('resources/read', { uri: 'skill://ops_runbook/SKILL.md' });

    expect(byPath.result).toBeDefined();
    expect(byId.error?.code).toBe(-32602);
  });

  it('answers an unknown skill and a file a skill does not serve with -32602 on a 2025-11-25 session', async () => {
    for (const uri of ['skill://no-such-skill/SKILL.md', 'skill://review-pr/references/missing.md']) {
      const reply = await client.request('resources/read', { uri });
      expect(reply.error).toMatchObject({
        code: -32602,
        data: expect.objectContaining({ code: 'RESOURCE_NOT_FOUND' }),
      });
    }
  });

  it('announces a skill registered at runtime with resources/list_changed, never skills/list_changed', async () => {
    await scope.skills.registerSkillContent({
      id: 'late-one',
      name: 'late-one',
      description: 'Registered after startup',
      instructions: 'Go.',
      tools: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(notifications).toContain('notifications/resources/list_changed');
    expect(notifications).not.toContain('notifications/skills/list_changed');
  });
});
