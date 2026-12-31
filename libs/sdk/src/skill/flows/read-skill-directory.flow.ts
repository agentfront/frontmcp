import { internalZ as z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions, type SkillEntry } from '../../common';
import { InvalidInputError, PublicMcpError } from '../../errors';
import { decodeOffsetCursor, encodeOffsetCursor } from '../../transport/mcp-handlers/skills-cursor';
import {
  ResourcesDirectoryReadRequestSchema,
  ResourcesDirectoryReadResultSchema,
} from '../../transport/mcp-handlers/skills-mcp.types';
import type { SkillDirectoryChild } from '../sep-2640/sep-2640.skill-entry';
import { assertSkillCatalogLoaded } from '../skill-catalog-source';

const DIRECTORY_PAGE_SIZE = 100;

const inputSchema = z.object({
  request: ResourcesDirectoryReadRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = ResourcesDirectoryReadResultSchema;

const stateSchema = z.object({
  uri: z.string(),
  start: z.number(),
  skill: z.any(),
  path: z.string(),
  children: z.array(z.any()),
});

const plan = {
  pre: ['parseInput', 'ensureSkillsLoaded'],
  execute: ['findDirectory', 'authorizeDirectory', 'readDirectory'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'resources:read-directory': FlowRunOptions<
      ReadSkillDirectoryFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'resources:read-directory' as const;
const { Stage } = FlowHooksOf<'resources:read-directory'>(name);

/**
 * `resources/directory/read` (SEP-2640): the direct children of a directory inside a skill the caller may see, its
 * root included. A URI that is not such a directory answers invalid params (-32602).
 */
@Flow({ name, plan, inputSchema, outputSchema, access: 'authorized' })
export default class ReadSkillDirectoryFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('ReadSkillDirectoryFlow');

  private get authInfo(): unknown {
    return (this.input.ctx as { authInfo?: unknown } | undefined)?.authInfo;
  }

  private notDirectory(): PublicMcpError {
    return new PublicMcpError(`${this.state.required.uri} is not a directory resource`, 'INVALID_PARAMS', 400);
  }

  @Stage('parseInput')
  async parseInput() {
    let params: z.infer<typeof ResourcesDirectoryReadRequestSchema>['params'];
    try {
      params = inputSchema.parse(this.rawInput).request.params;
    } catch (error) {
      throw new InvalidInputError('Invalid Input', error instanceof z.ZodError ? error.issues : undefined);
    }
    this.state.set({ uri: params.uri });
    this.state.set({ start: params.cursor === undefined ? 0 : decodeOffsetCursor(params.cursor) });
  }

  @Stage('ensureSkillsLoaded')
  async ensureSkillsLoaded() {
    await assertSkillCatalogLoaded(this.scope);
  }

  @Stage('findDirectory')
  async findDirectory() {
    const { findSkillDirectory, readProviderSkillDirectory } = await import('../sep-2640/sep-2640.skill-entry.js');
    const { uri } = this.state.required;
    const directory = findSkillDirectory(this.scope, uri);
    if (directory) {
      this.state.set({ skill: directory.skill, path: directory.path });
      return;
    }
    // Read here, since the provider's skill is judged as it is found
    const children = await readProviderSkillDirectory(this.scope, uri, this.authInfo, this.input.ctx ?? {});
    if (!children) throw this.notDirectory();
    this.state.set({ children });
  }

  @Stage('authorizeDirectory')
  async authorizeDirectory() {
    if (this.state.children) return;
    const { isSkillShownTo } = await import('../sep-2640/sep-2640.skill-entry.js');
    const skill = this.state.required.skill as SkillEntry;
    if (!(await isSkillShownTo(this.scope, skill, this.authInfo, this.input.ctx ?? {}))) throw this.notDirectory();
  }

  @Stage('readDirectory')
  async readDirectory() {
    if (this.state.children) return;
    const { readSkillDirectory } = await import('../sep-2640/sep-2640.skill-entry.js');
    const { skill, path } = this.state.required;
    const children = await readSkillDirectory(this.scope, skill as SkillEntry, path, this.authInfo);
    if (!children) throw this.notDirectory();
    this.state.set({ children });
  }

  @Stage('finalize')
  async finalize() {
    const { start } = this.state.required;
    const children = this.state.required.children as SkillDirectoryChild[];
    const end = Math.min(children.length, start + DIRECTORY_PAGE_SIZE);
    this.respond({
      resources: children.slice(start, end),
      ...(end < children.length && { nextCursor: encodeOffsetCursor(end) }),
    });
  }
}
