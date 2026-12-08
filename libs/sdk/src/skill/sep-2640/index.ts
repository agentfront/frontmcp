// file: libs/sdk/src/skill/sep-2640/index.ts

/**
 * SEP-2640 (Skills Extension) conformance helpers.
 *
 * This module implements the convention defined by MCP SEP-2640 for serving
 * Agent Skills over MCP using the Resources primitive and the singular
 * `skill://` URI scheme — the only URI scheme FrontMCP serves skills under.
 *
 * @module skill/sep-2640
 */

export {
  SEP_2640_EXTENSION_ID,
  SKILL_MD_MIME_TYPE,
  SKILL_MD_PRIORITY,
  SKILL_SUPPORT_PRIORITY,
  SKILL_URI_SCHEME,
} from './sep-2640.constants';

export {
  buildSkillUri,
  isSkillUri,
  parseSkillUri,
  parseSkillUriWithKnownSkill,
  validateSkillPath,
  type ParsedSkillUri,
} from './sep-2640.uri';

export { serializeSkillMd } from './sep-2640.builders';
