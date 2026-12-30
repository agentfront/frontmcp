// file: libs/sdk/src/skill/read-skill/read-skill.tool.ts

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolResult, ReadResourceResult } from '@frontmcp/protocol';

import { describeBinary } from '../../agent/agent-builtin-tools';
import { Tool, ToolContext, type SkillEntry } from '../../common';
import { getCallSurface } from '../../context/call-surface';
import { isClientFacingError, PublicMcpError, ResourceNotFoundError, type McpError } from '../../errors';
import { failureOf } from '../../errors/mcp-answer';
import { isServedSkillUri } from '../../resource/served-skill-uri';
import { readSkillFile, readSkillMd } from '../sep-2640/sep-2640.read';
import { findExternalProviderSkill, findSkillByPath } from '../sep-2640/sep-2640.resource-helpers';
import { servesSkillResources } from '../sep-2640/sep-2640.serving';
import { isSkillShownTo, servedFilePathsOf } from '../sep-2640/sep-2640.skill-entry';
import { MAX_SKILL_CATALOG_CHARS, READ_SKILL_TOOL_NAME, sanitizeName } from '../skill-instructions.helper';
import { buildSkillUri } from '../skill-uri';
import { skillsListedTo, type SkillReader } from './listed-skills';

const SKILL_MD = 'SKILL.md';
const MAX_FILES_NAMED = 100;
/** The picture types every model reads. */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The errors of a read that say nothing was served, as opposed to a limit, or a refusal a hook gave. */
const NOT_SERVED_CODES = [
  'RESOURCE_NOT_FOUND',
  'INVALID_PARAMS',
  'RESOURCE_READ_ERROR',
  'INTERNAL_ERROR',
  'CAPABILITY_NOT_AVAILABLE',
  'PUBLIC_ACCESS_DENIED',
];

const inputSchema = {
  name: z
    .string()
    .min(1)
    .max(256)
    .describe('The skill to read. An unknown name answers with the names of the skills you can read'),
  file: z
    .string()
    .min(1)
    .max(1024)
    .default(SKILL_MD)
    .describe('Another file of the skill, as its text links to it, such as references/oven.md'),
};

type ReadSkillInput = z.infer<z.ZodObject<typeof inputSchema>>;

/** The tool's description without the skills, which `tools/list` adds for each caller. It names no skill. */
export const READ_SKILL_DESCRIPTION =
  "Read one of this server's skills: how a task is done here. When a skill fits the task, read it before you start, " +
  'then read the files its text links to.';

/** A cache plugin keeps no answer: what a caller may read can change between two calls. */
const NEVER_CACHED = { cache: { ttl: 0 } };

/**
 * The tool `skillsConfig.tool` adds: the skills, for an app that only gives its model tools.
 *
 * It answers what `resources/read` of the same `skill://` file answers this caller, through the same flow, so the same
 * checks and hooks apply. Without `skill://` resources (`mcpResources: false`) it reads the file as they would.
 *
 * @internal
 */
@Tool({
  ...NEVER_CACHED,
  name: READ_SKILL_TOOL_NAME,
  title: 'Read a skill',
  description: READ_SKILL_DESCRIPTION,
  inputSchema,
  annotations: { readOnlyHint: true },
})
export class ReadSkillTool extends ToolContext {
  async execute({ name, file: link }: ReadSkillInput): Promise<CallToolResult> {
    const file = link.startsWith('./') ? link.slice(2) : link;
    let result: ReadResourceResult;
    try {
      result = await this.read(name, file);
    } catch (error) {
      throw await this.refusalOf(failureOf(error), name, file);
    }
    return { content: result.contents.map(contentBlockOf) };
  }

  private get reader(): SkillReader & { authInfo: Record<string, unknown> } {
    return { authInfo: this.getAuthInfo() as Record<string, unknown>, surface: getCallSurface() };
  }

  private read(name: string, file: string): Promise<ReadResourceResult> {
    const segments = segmentsOf(file);
    const uri = buildSkillUri(name.split('/'), file);
    // Its URI would be that of another skill's SKILL.md
    if (segments.length > 1 && segments[segments.length - 1] === SKILL_MD) throw new ResourceNotFoundError(uri);
    if (servesSkillResources(this.scope)) {
      return this.scope.runFlowForOutput('resources:read-resource', {
        request: { method: 'resources/read', params: { uri } },
        // `publicAccess` counted this call already, and checks nothing more of a skill's file
        ctx: { ...this.reader, agentPrivateCall: isServedSkillUri(this.scope, uri) },
      });
    }
    const { authInfo } = this.reader;
    return segments[0] === SKILL_MD
      ? readSkillMd(this.scope, uri, { skillPath: name }, authInfo)
      : readSkillFile(this.scope, uri, { skillPath: name, filePath: file }, authInfo);
  }

  /** What a failed read answers: the same for a skill that doesn't exist and one the caller may not read. */
  private async refusalOf(failure: unknown, name: string, file: string): Promise<unknown> {
    if (isClientFacingError(failure) && !NOT_SERVED_CODES.includes((failure as McpError).code)) return failure;
    const skill = await this.findReadableSkill(name);
    if (!skill) return this.skillNotFound(name);
    const files = await this.filesOf(skill);
    // A file that is there and can't be read is the server's failure, not a wrong name
    return !files || files.includes(segmentsOf(file).join('/')) ? failure : fileNotFound(name, file, files);
  }

  private async findReadableSkill(name: string): Promise<SkillEntry | undefined> {
    const skill = findSkillByPath(this.scope, name) ?? (await findExternalProviderSkill(this.scope, name))?.entry;
    const { reader } = this;
    return skill && (await isSkillShownTo(this.scope, skill, reader.authInfo, reader)) ? skill : undefined;
  }

  /** The files the skill serves, unless one of them can't be read. An external provider's skill has only its SKILL.md. */
  private async filesOf(skill: SkillEntry): Promise<string[] | undefined> {
    if (!this.scope.skills.getSkills(true).includes(skill)) return [SKILL_MD];
    try {
      return await servedFilePathsOf(skill);
    } catch {
      return undefined;
    }
  }

  private async skillNotFound(name: string): Promise<PublicMcpError> {
    const skills = await skillsListedTo(this.scope, this.reader);
    const names = listWithin(
      skills.map((skill) => skill.getSkillPath()),
      MAX_SKILL_CATALOG_CHARS,
    );
    const readable = skills.length > 0 ? `The skills you can read: ${names}.` : 'There is no skill you can read.';
    return new PublicMcpError(`No skill is named "${sanitizeName(name)}". ${readable}`, 'SKILL_NOT_FOUND', 404);
  }
}

function segmentsOf(file: string): string[] {
  return file.split('/').filter((segment) => segment.length > 0);
}

function fileNotFound(name: string, file: string, files: readonly string[]): PublicMcpError {
  const more = files.length > MAX_FILES_NAMED ? `, and ${files.length - MAX_FILES_NAMED} more` : '';
  const served = files.slice(0, MAX_FILES_NAMED).join(', ');
  return new PublicMcpError(
    `The skill "${sanitizeName(name)}" has no file "${sanitizeName(file)}". It has: ${served}${more}.`,
    'SKILL_FILE_NOT_FOUND',
    404,
  );
}

/** `names` joined up to `maxChars`, then how many are left. */
function listWithin(names: readonly string[], maxChars: number): string {
  let length = 0;
  const fitting = names.filter((name) => (length += name.length + 2) <= maxChars);
  const left = names.length - fitting.length;
  return left > 0 ? `${fitting.join(', ')}, and ${left} more` : fitting.join(', ');
}

/** Text as it is, a picture as an image, and one line in place of any other binary file, which no model can read. */
function contentBlockOf(content: ReadResourceResult['contents'][number]): CallToolResult['content'][number] {
  if ('text' in content) return { type: 'text', text: content.text };
  const { uri, mimeType, blob } = content;
  if (mimeType && IMAGE_TYPES.includes(mimeType)) return { type: 'image', data: blob, mimeType };
  return { type: 'text', text: describeBinary(uri, mimeType, blob) };
}
