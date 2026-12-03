import { internalZ as z } from '@frontmcp/lazy-zod';

// ═══════════════════════════════════════════════════════════════════════════
// Skills Search Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request schema for skills/search custom MCP method.
 */
export const SkillsSearchRequestSchema = z.object({
  method: z.literal('skills/search'),
  params: z.object({
    query: z.string().describe('Search query string'),
    tags: z.array(z.string()).optional().describe('Filter by specific tags'),
    tools: z.array(z.string()).optional().describe('Filter by specific tools'),
    limit: z.number().min(1).max(50).optional().describe('Maximum results (1-50, default: 10)'),
    requireAllTools: z.boolean().optional().describe('Require all specified tools'),
  }),
});

export type SkillsSearchRequest = z.infer<typeof SkillsSearchRequestSchema>;

/**
 * Response schema for skills/search validation.
 */
export const SkillsSearchResultSchema = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      score: z.number(),
      tags: z.array(z.string()).optional(),
      tools: z.array(z.object({ name: z.string(), available: z.boolean() })),
      source: z.enum(['local', 'external']),
      bundleVersion: z.string().optional().describe('Version of the bundle a runtime-registered skill came from'),
    }),
  ),
  total: z.number(),
  hasMore: z.boolean(),
  guidance: z.string(),
});

/**
 * Skills search result type.
 * Index signature allows additional server-provided properties for forward compatibility.
 */
export type SkillsSearchResult = z.infer<typeof SkillsSearchResultSchema> & {
  [key: string]: unknown;
};

// ═══════════════════════════════════════════════════════════════════════════
// Skills Load Types
// ═══════════════════════════════════════════════════════════════════════════

/** The most skill IDs one skills/load request may name. */
export const MAX_SKILLS_PER_LOAD = 100;

/**
 * Request schema for skills/load custom MCP method.
 */
export const SkillsLoadRequestSchema = z.object({
  method: z.literal('skills/load'),
  params: z.object({
    skillIds: z.array(z.string()).min(1).max(MAX_SKILLS_PER_LOAD).describe('Array of skill IDs to load'),
    format: z
      .enum(['full', 'markdown', 'instructions-only'])
      .optional()
      .describe(
        "'full' (default): the fields with tool schemas, and formattedContent; 'markdown': formattedContent alone, without instructions and parameters; 'instructions-only': no tool schemas",
      ),
    activateSession: z.boolean().optional().describe('Whether to activate a skill session'),
    policyMode: z.enum(['strict', 'approval', 'permissive']).optional().describe('Policy mode for session'),
  }),
});

export type SkillsLoadRequest = z.infer<typeof SkillsLoadRequestSchema>;

/**
 * Response schema for skills/load validation.
 */
export const SkillsLoadResultSchema = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      instructions: z.string().optional(),
      tools: z.array(
        z.object({
          name: z.string(),
          purpose: z.string().optional(),
          available: z.boolean(),
          inputSchema: z.unknown().optional(),
          outputSchema: z.unknown().optional(),
        }),
      ),
      parameters: z
        .array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            required: z.boolean().optional(),
            type: z.string().optional(),
          }),
        )
        .optional(),
      availableTools: z.array(z.string()),
      missingTools: z.array(z.string()),
      isComplete: z.boolean(),
      formattedContent: z.string(),
      session: z
        .object({
          activated: z.boolean(),
          sessionId: z.string().optional(),
          policyMode: z.string().optional(),
          allowedTools: z.array(z.string()).optional(),
        })
        .optional(),
    }),
  ),
  summary: z.object({
    totalSkills: z.number(),
    totalTools: z.number(),
    allToolsAvailable: z.boolean(),
    combinedWarnings: z.array(z.string()).optional(),
  }),
  nextSteps: z.string(),
});

/**
 * Skills load result type.
 * Index signature allows additional server-provided properties for forward compatibility.
 */
export type SkillsLoadResult = z.infer<typeof SkillsLoadResultSchema> & {
  [key: string]: unknown;
};

// ═══════════════════════════════════════════════════════════════════════════
// Skills List Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request schema for skills/list custom MCP method.
 */
export const SkillsListRequestSchema = z.object({
  method: z.literal('skills/list'),
  params: z
    .object({
      offset: z.number().min(0).optional().describe('Number of skills to skip'),
      limit: z.number().min(1).max(100).optional().describe('Maximum skills to return'),
      tags: z.array(z.string()).optional().describe('Filter by specific tags'),
      sortBy: z.enum(['name', 'priority', 'createdAt']).optional().describe('Field to sort by'),
      sortOrder: z.enum(['asc', 'desc']).optional().describe('Sort order'),
      includeHidden: z.boolean().optional().describe('Include hidden skills'),
      cursor: z.string().optional().describe('Opaque cursor from a previous nextCursor (SEP-2640)'),
    })
    .optional(),
});

export type SkillsListRequest = z.infer<typeof SkillsListRequestSchema>;

/**
 * One file of a skill in a SEP-2640 entry: its URI, and the SHA-256 digest and size of the exact
 * bytes `resources/read` returns for it.
 */
export const SkillFileEntrySchema = z.object({
  uri: z.string(),
  digest: z.string().regex(/^sha256:[\da-f]{64}$/),
  size: z.number().int().nonnegative(),
});

/** Every file of a skill, `SKILL.md` included, or `"dynamic"`. */
export const SkillEntryResourcesSchema = z.union([z.array(SkillFileEntrySchema), z.literal('dynamic')]);

/** The SEP-2640 fields of a skill entry: its `SKILL.md` URI, the frontmatter verbatim, and the file manifest. */
const sep2640EntryShape = {
  uri: z.string(),
  frontmatter: z.record(z.string(), z.unknown()),
  resources: SkillEntryResourcesSchema,
};

/** `ttlMs` and `cacheScope`, which protocol 2026-07-28 adds to the skills results. */
const cacheFieldsShape = {
  ttlMs: z.number().int().nonnegative().optional(),
  cacheScope: z.enum(['public', 'private']).optional(),
};

/**
 * Response schema for skills/list validation.
 */
export const SkillsListResultSchema = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      tags: z.array(z.string()).optional(),
      priority: z.number().optional(),
      bundleVersion: z.string().optional().describe('Version of the bundle a runtime-registered skill came from'),
      uri: sep2640EntryShape.uri.optional(),
      frontmatter: sep2640EntryShape.frontmatter.optional(),
      resources: sep2640EntryShape.resources.optional(),
    }),
  ),
  total: z.number(),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
  ...cacheFieldsShape,
});

/**
 * Skills list result type.
 * Index signature allows additional server-provided properties for forward compatibility.
 */
export type SkillsListResult = z.infer<typeof SkillsListResultSchema> & {
  [key: string]: unknown;
};

// ═══════════════════════════════════════════════════════════════════════════
// Skills Get Types (SEP-2640)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request schema for `skills/get`: one skill by its `SKILL.md` URI, listed or not.
 */
export const SkillsGetRequestSchema = z.object({
  method: z.literal('skills/get'),
  params: z.object({
    uri: z.string().describe("The skill's SKILL.md URI"),
  }),
});

export type SkillsGetRequest = z.infer<typeof SkillsGetRequestSchema>;

/**
 * Response schema for `skills/get`: the skill's SEP-2640 entry, with the same extra keys a
 * `skills/list` entry carries.
 */
export const SkillsGetResultSchema = z.object({
  skill: z.object({
    ...sep2640EntryShape,
    id: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
    priority: z.number().optional(),
    bundleVersion: z.string().optional(),
  }),
  ...cacheFieldsShape,
});

/**
 * Skills get result type.
 * Index signature allows additional server-provided properties for forward compatibility.
 */
export type SkillsGetResult = z.infer<typeof SkillsGetResultSchema> & {
  [key: string]: unknown;
};

// ═══════════════════════════════════════════════════════════════════════════
// Directory Read Types (SEP-2640)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request schema for `resources/directory/read`: the direct children of a directory resource.
 */
export const ResourcesDirectoryReadRequestSchema = z.object({
  method: z.literal('resources/directory/read'),
  params: z.object({
    uri: z.string().describe('URI of the directory resource to read'),
    cursor: z.string().optional().describe('Opaque cursor from a previous nextCursor'),
  }),
});

export type ResourcesDirectoryReadRequest = z.infer<typeof ResourcesDirectoryReadRequestSchema>;

/**
 * Response schema for `resources/directory/read`: each child is a subdirectory (`inode/directory`) or a
 * file with its MIME type and size.
 */
export const ResourcesDirectoryReadResultSchema = z.object({
  resources: z.array(
    z.object({
      uri: z.string(),
      name: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative().optional(),
    }),
  ),
  nextCursor: z.string().optional(),
  ...cacheFieldsShape,
});

/**
 * Directory read result type.
 * Index signature allows additional server-provided properties for forward compatibility.
 */
export type ResourcesDirectoryReadResult = z.infer<typeof ResourcesDirectoryReadResultSchema> & {
  [key: string]: unknown;
};
