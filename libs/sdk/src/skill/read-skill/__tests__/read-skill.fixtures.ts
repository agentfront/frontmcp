import { writeFile as writeBytes } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, symlink, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import type { FrontMcpConfigInput } from '../../../common';
import type { Scope } from '../../../scope/scope.instance';
import { createInMemoryServer, type CreateInMemoryServerOptions } from '../../../transport/in-memory-server';

export const SKILL_MD =
  '---\nname: bake-croissants\ndescription: How this bakery makes croissants\n---\n\n' +
  '# Croissants\n\nHeat the [oven](references/oven.md) first.\n';
export const OVEN_MD = '# Oven\n\n200 degrees, with steam.\n';
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
export const ARCHIVE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
export const OUTSIDE_TEXT = 'a file outside the skill';

/** The folder of the `bake-croissants` skill, with a link to a file and one to a folder outside it. */
export async function writeCroissantsFolder(): Promise<string> {
  const root = await mkdtemp(joinPath(tmpdir(), 'read-skill-'));
  const outside = joinPath(root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(joinPath(outside, 'secret.md'), OUTSIDE_TEXT);
  const folder = joinPath(root, 'bake-croissants');
  await mkdir(joinPath(folder, 'references'), { recursive: true });
  await mkdir(joinPath(folder, 'assets'), { recursive: true });
  await writeFile(joinPath(folder, 'SKILL.md'), SKILL_MD);
  await writeFile(joinPath(folder, 'references', 'oven.md'), OVEN_MD);
  await writeFile(joinPath(folder, 'references', 'day old.md'), 'Make almond croissants.');
  await writeBytes(joinPath(folder, 'assets', 'shape.png'), PNG);
  await writeBytes(joinPath(folder, 'assets', 'labels.zip'), ARCHIVE);
  await symlink(joinPath(outside, 'secret.md'), joinPath(folder, 'references', 'linked.md'));
  await symlink(outside, joinPath(folder, 'references', 'linked-folder'));
  return folder;
}

export const callerAuth = (
  sub: string,
  claims: Record<string, unknown> = {},
): CreateInMemoryServerOptions['authInfo'] => ({
  token: `token-of-${sub}`,
  clientId: 'client',
  scopes: [],
  extra: { user: { sub, ...claims } },
});

export interface ToolAnswer {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface ListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** An MCP client of one caller. */
export class SkillReaderClient {
  constructor(readonly raw: RawSessionClient) {}

  async listTools(): Promise<ListedTool[]> {
    const reply = await this.raw.request('tools/list', {});
    return reply.result?.['tools'] as ListedTool[];
  }

  async readSkillTool(): Promise<ListedTool | undefined> {
    return (await this.listTools()).find(({ name }) => name === 'read_skill');
  }

  async call(name: string, args: Record<string, unknown>, params: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const reply = await this.raw.request('tools/call', { name, arguments: args, ...params });
    if (reply.error) throw new Error(`${reply.error.code}: ${reply.error.message}`);
    return reply.result as unknown as ToolAnswer;
  }

  /** The text `read_skill` answers with, of a skill or of an error. */
  async read(name: string, file?: string): Promise<string> {
    const { content } = await this.call('read_skill', { name, ...(file !== undefined && { file }) });
    return content.map(({ text }) => text).join('\n');
  }
}

/** A server, and the clients of its callers. */
export class SkillReaderServer {
  private readonly closers: Array<() => Promise<void>> = [];

  private constructor(readonly fetchServer: TestFetchServer) {}

  static async start(config: FrontMcpConfigInput): Promise<SkillReaderServer> {
    return new SkillReaderServer(await createTestFetchServer(config));
  }

  get scope(): Scope {
    return this.fetchServer.instance.getScopes()[0] as Scope;
  }

  async connect(authInfo = callerAuth('baker')): Promise<SkillReaderClient> {
    const inMemory = await createInMemoryServer(this.scope, { authInfo });
    this.closers.push(inMemory.close);
    const raw = new RawSessionClient(inMemory.clientTransport);
    await raw.initialize();
    return new SkillReaderClient(raw);
  }

  async stop(): Promise<void> {
    for (const close of this.closers) await close();
    await this.scope.dispose();
  }
}
