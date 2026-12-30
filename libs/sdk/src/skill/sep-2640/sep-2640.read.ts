// file: libs/sdk/src/skill/sep-2640/sep-2640.read.ts

/**
 * What a read of a `skill://` file answers, for the resource templates and for the `read_skill` tool of a server
 * without `skill://` resources.
 */

import type { ReadResourceResult } from '@frontmcp/protocol';

import type { ScopeEntry } from '../../common';
import { SkillResourceNotFoundError } from '../errors/skill-resource-not-found.error';
import { isSkillServable } from '../skill-filter.helper';
import type { SkillInstance } from '../skill.instance';
import { SKILL_MD_MIME_TYPE } from './sep-2640.constants';
import {
  assertSkillReadable,
  findAndLoadSkillByPath,
  findExternalProviderSkill,
  findSkillByPath,
  findSkillOfFile,
  readSkillFileByPath,
  renderServedSkillMd,
  renderSkillMd,
} from './sep-2640.resource-helpers';

/** The caller a skill is read for. */
type ReaderAuthInfo = Record<string, unknown>;

/** `skill://{+skillPath}/SKILL.md` as this caller reads it. */
export async function readSkillMd(
  scope: ScopeEntry,
  uri: string,
  { skillPath }: { skillPath: string },
  authInfo: ReaderAuthInfo,
): Promise<ReadResourceResult> {
  const text = await skillMdFor(scope, skillPath, authInfo);
  return { contents: [{ uri, mimeType: SKILL_MD_MIME_TYPE, text }] };
}

/** The `SKILL.md` of the registered skill at `skillPath`, or else of one a read-only external provider serves there. */
async function skillMdFor(scope: ScopeEntry, skillPath: string, authInfo: ReaderAuthInfo): Promise<string> {
  const entry = findSkillByPath(scope, skillPath);
  const uri = `skill://${skillPath}/SKILL.md`;
  if (!entry) {
    const external = await findExternalProviderSkill(scope, skillPath);
    if (external) {
      // Judged as a registered skill is: not found when the caller may not see it, else its authorities
      if (!(await isSkillServable(scope, external.entry))) throw new SkillResourceNotFoundError(uri);
      await assertSkillReadable(scope, external.entry, authInfo, uri);
      return renderSkillMd(scope, external.content, authInfo);
    }
  }
  // A hidden skill is judged before it loads, so a caller it is not for can't tell a failed load from an unknown skill
  if (entry?.metadata.hideFromDiscovery === true) await assertSkillReadable(scope, entry, authInfo, uri);
  const { loadResult, instance } = await findAndLoadSkillByPath(scope, skillPath);
  // An authority-gated skill the caller may not use reads as unknown (-32602)
  await assertSkillReadable(scope, instance, authInfo, uri);
  return renderServedSkillMd(scope, instance, loadResult.skill, authInfo);
}

/** `skill://{+skillPath}/{+filePath}`, any other file of a skill, as this caller reads it. */
export async function readSkillFile(
  scope: ScopeEntry,
  uri: string,
  params: { skillPath: string; filePath: string },
  authInfo: ReaderAuthInfo,
): Promise<ReadResourceResult> {
  // SKILL.md is served by a different (more specific) template. If a
  // request slips through here for SKILL.md, defer rather than serve the
  // wrong content.
  if (params.filePath === 'SKILL.md' || params.filePath.endsWith('/SKILL.md')) {
    throw new SkillResourceNotFoundError(uri);
  }

  // Find the instance to read from. We don't go through findAndLoadSkillByPath
  // because we don't need the SkillContent — only the base directory.
  const { skill, skillPath, filePath } = findSkillOfFile(scope, params);
  if (!skill) {
    // Fallback: attempt a load to surface the same error users see for SKILL.md
    await findAndLoadSkillByPath(scope, skillPath);
    throw new SkillResourceNotFoundError(uri);
  }
  if (!(await isSkillServable(scope, skill))) {
    throw new SkillResourceNotFoundError(uri);
  }

  // A skill the caller may not use answers as an unknown skill's files do: not found, naming its SKILL.md
  await assertSkillReadable(scope, skill, authInfo, `skill://${skillPath}/SKILL.md`);
  const result = await readSkillFileByPath(skill as SkillInstance, filePath);

  // Emit the MCP `TextResourceContents` branch for text files and the
  // `BlobResourceContents` branch for binary assets (PNG, JPEG,
  // archives) so consumers can rebuild the original bytes.
  return {
    contents: [
      result.kind === 'text'
        ? { uri, mimeType: result.mimeType, text: result.content }
        : { uri, mimeType: result.mimeType, blob: result.blob },
    ],
  };
}
