// file: libs/sdk/src/skill/sep-2640/sep-2640.constants.ts

/**
 * Constants for MCP SEP-2640 (Skills Extension) conformance.
 *
 * SEP-2640 serves Agent Skills over MCP as resources under the `skill://` URI
 * scheme, listed by `skills/list`, fetched one at a time by `skills/get`, with
 * `resources/directory/read` for a skill's directories.
 *
 * @see https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2640
 * @see https://github.com/modelcontextprotocol/experimental-ext-skills
 */

/**
 * The extension identifier as declared in the server `initialize` response
 * under `capabilities.extensions[<id>]`.
 */
export const SEP_2640_EXTENSION_ID = 'io.modelcontextprotocol/skills' as const;

/**
 * Singular `skill://` URI scheme used by SEP-2640 and four converged
 * implementations (FastMCP 3.0, NimbleBrain, skilljack-mcp, skillsdotnet).
 *
 * This is the only URI scheme FrontMCP serves skills under — there is no
 * back-compat plural `skills://` scheme.
 */
export const SKILL_URI_SCHEME = 'skill://' as const;

/**
 * Test whether a URI uses the `skill://` scheme, whose letters may be in any case (RFC 3986 §3.1).
 */
export function isSkillUri(uri: string): boolean {
  return uri.slice(0, SKILL_URI_SCHEME.length).toLowerCase() === SKILL_URI_SCHEME;
}

/**
 * Recommended MIME type for a `SKILL.md` resource.
 */
export const SKILL_MD_MIME_TYPE = 'text/markdown' as const;

/**
 * Recommended `annotations.priority` for the primary `SKILL.md` resource.
 * Hosts use this to decide what to load first under progressive disclosure.
 */
export const SKILL_MD_PRIORITY = 0.8 as const;

/**
 * Recommended `annotations.priority` for supporting reference / example /
 * script files.
 */
export const SKILL_SUPPORT_PRIORITY = 0.3 as const;
