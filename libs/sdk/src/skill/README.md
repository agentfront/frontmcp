# Skill System

This directory implements the Skill discovery and loading system. It covers:

- Skill representation and metadata schemas
- Discovery via TF-IDF search
- Session-based tool authorization
- Tool validation at initialization and load time
- MCP resource integration (SEP-2640 `skill://` URI scheme)

The README is intended for contributors who want to add skills, integrate external skill providers, or extend the session/authorization system.

## Overview

A Skill is a modular knowledge/workflow package that teaches AI how to perform multi-step tasks using tools. Unlike tools (individual actions), skills are recipes/playbooks that combine tools into coherent workflows.

Key differences from tools:

| Aspect       | Skill                          | Tool                    |
| ------------ | ------------------------------ | ----------------------- |
| Purpose      | Multi-step workflows           | Execute single actions  |
| Contains     | Instructions + tool references | Execution logic         |
| Direction    | Model loads on demand          | Model triggers directly |
| Side effects | No (guidance only)             | Yes (mutations, calls)  |

## Architecture

```text
                         SkillRegistry (Main Facade)
                                  |
              +-------------------+-------------------+
              |                   |                   |
        Local Skills         Instruction          External Provider
     (Map<token, SkillInstance>)  Loader            (optional)
              |                   |                   |
    +--------------------+    Fetches from:    SkillStorageProvider
    |                    |    - Inline string       interface
  @Skill             skill()  - File path              |
  decorator          helper   - URL               VectorDBSkillProvider
                                                 (external vector DB)
```

**Data Flow:**

1. **Registration**: Skills defined via `@Skill` decorator or `skill()` helper are normalized to `SkillRecord`
2. **Initialization**: Registry creates `SkillInstance` for each record, validates tool refs against ToolRegistry
3. **Search**: Queries local skills via TF-IDF, then external provider if configured
4. **Load**: Fetches instructions (from inline/file/URL), returns `SkillContent` with tool validation

## Key Design Decisions

1. **Core SDK**: Skills live in `libs/sdk/src/skill/` (not plugin-only)
2. **Instruction Sources**: Inline string, file, URL (inline recommended for dependency graph)
3. **SkillContext**: Lightweight class for hooks, no `execute()` method
4. **Discovery**: Search/Load only (no auto-injection into prompts)
5. **External Storage**: Hybrid local + external via `SkillStorageProvider`
6. **Tool Validation**: Configurable validation modes (`strict`, `warn`, `ignore`) with graceful degradation

## Files in this folder

### Core Files

- **skill.registry.ts** - Central skill registry with search, load, and adoption from child registries
- **skill.instance.ts** - Individual skill wrapper that handles instruction loading and content building
- **skill.utils.ts** - Normalization, metadata collection, instruction loading, and LLM formatting
- **skill.events.ts** - Event emitter for skill change notifications
- **skill-validator.ts** - Tool validation to check availability of referenced tools
- **skill-storage.interface.ts** - Storage provider interface for search/load operations
- **skill-storage.factory.ts** - Factory for creating storage providers (memory, vector DB)

### Session & Security

- **session/skill-session.types.ts** - Session state, policy modes, and authorization result types
- **session/skill-session.manager.ts** - AsyncLocalStorage-based session manager for multi-skill support
- **session/skill-session-store.interface.ts** - Session persistence interface with memory implementation

### Guards & Errors

- **guards/tool-authorization.guard.ts** - Tool authorization guard that enforces skill allowlists
- **errors/tool-not-allowed.error.ts** - Authorization errors (`ToolNotAllowedError`, `ToolApprovalRequiredError`)

### MCP Integration

Skills are exposed through multiple MCP interfaces:

**MCP Resources (SEP-2640 `skill://` URI scheme):**

- **sep-2640/resources/skill-md.resource.ts** — `skill://{+skillPath}/SKILL.md` template returning the **raw** SKILL.md (frontmatter + body) so the result is identical to a filesystem-sourced skill, per SEP-2640's "Hosts: Unified Treatment of Filesystem and MCP Skills" guidance
- **sep-2640/resources/skill-file.resource.ts** — `skill://{+skillPath}/{+filePath}` template exposing every file inside a skill directory (`references/`, `examples/`, `scripts/`, `assets/`, top-level `LICENSE`, etc.) with path-traversal protection

`{+skillPath}` may be a single segment (`git-workflow`) or nested
(`acme/billing/refunds`). The final segment MUST equal the skill's
frontmatter `name`. The legacy plural `skills://` scheme has been removed. A skill
loaded with `skillDir()` serves its files byte-for-byte, `SKILL.md` included. A
`skill://` URI that serves nothing the caller may read answers `-32602`.

Both resource templates support auto-complete for `skillPath` and `filePath` parameters.

**The `read_skill` tool (`skillsConfig.tool`, off by default):**

- **read-skill/read-skill.tool.ts** - The tool. It runs `resources:read-resource` for the `skill://` file, or `sep-2640/sep-2640.read.ts` directly when `mcpResources` is `false`, so the resources and the tool share one resolver and one set of checks. A failed read answers the same for an unknown skill and one the caller may not read
- **read-skill/read-skill.listing.ts** - Hooks on `tools:list-tools` and `tools:filter`: a per-request view of the tool whose description names the caller's skills, and no tool for a caller who may see none. The tool's own metadata names no skill, since every caller shares it
- **read-skill/listed-skills.ts** - The skills a caller may discover, as `skills/list` has them
- **read-skill/register-read-skill.ts** - Registration, and `notifications/tools/list_changed` when the skills change

**MCP Flows (internal):**

- **flows/search-skills.flow.ts** - `skills:search` MCP flow for skill discovery
- **flows/load-skill.flow.ts** - `skills:load` MCP flow for loading skill content
- **flows/list-skills.flow.ts**, **flows/get-skill.flow.ts**, **flows/read-skill-directory.flow.ts** - `skills:list`, `skills:get` and `resources:read-directory`, the hookable flows behind `skills/list`, `skills/get` and `resources/directory/read`

**MCP Custom Methods (for DirectClient):**

- `skills/search` - Search for skills via MCP protocol
- `skills/load` - Load skills by ID via MCP protocol
- `skills/list` - The SEP-2640 entries (`uri`, `frontmatter`, `resources`), paged by `cursor`; changes are announced with `notifications/resources/list_changed`

See `libs/sdk/src/transport/mcp-handlers/skills-*.handler.ts` for MCP handler implementations.

### Storage Providers

- **providers/memory-skill.provider.ts** - In-memory TF-IDF provider for local skill search

### Hooks

- **hooks/skill-tool.hook.ts** - Hook factory for creating tool authorization guards

## Core Types

### SkillMetadata

```typescript
interface SkillMetadata {
  id?: string; // Unique identifier
  name: string; // Unique name for discovery
  description: string; // Short description for search
  instructions: SkillInstructionSource; // Detailed guidance
  tools?: SkillToolInput[]; // Tool references (class, string, or detailed ref)
  tags?: string[]; // Categorization
  parameters?: SkillParameter[]; // Input parameters
  examples?: SkillExample[]; // Usage examples
  priority?: number; // Search ranking weight (default: 0)
  hideFromDiscovery?: boolean; // Internal skills flag (default: false)
  toolValidation?: 'strict' | 'warn' | 'ignore'; // Validation mode (default: 'warn')
}
```

### SkillInstructionSource

```typescript
type SkillInstructionSource =
  | string // Inline instructions
  | { file: string } // File path to instructions
  | { url: string }; // URL to fetch instructions
```

### SkillToolRef

```typescript
interface SkillToolRef {
  name: string; // Tool name
  purpose?: string; // Why/how the tool is used
  required?: boolean; // Whether tool is required
}

// Tool inputs can also be classes or strings
type SkillToolInput = string | Type<ToolContext> | SkillToolRef | SkillToolRefWithClass;
```

### SkillContent (Loaded Skill)

```typescript
interface SkillContent {
  id: string;
  name: string;
  description: string;
  instructions: string; // Resolved instructions
  tools: Array<{ name: string; purpose?: string }>;
  parameters?: SkillParameter[];
  examples?: SkillExample[];
}
```

## SkillRegistry

The `SkillRegistry` is the main facade for skill management:

```typescript
export default class SkillRegistry
  extends RegistryAbstract<SkillInstance, SkillRecord, SkillType[]>
  implements SkillRegistryInterface
{
  // Get all skills (optionally including hidden)
  getSkills(includeHidden?: boolean): SkillEntry[];

  // Find skill by name or qualified name
  findByName(name: string): SkillEntry | undefined;
  findByQualifiedName(qualifiedName: string): SkillEntry | undefined;

  // Search using TF-IDF
  search(query: string, options?: SkillSearchOptions): Promise<SkillSearchResult[]>;

  // Load full skill content
  loadSkill(skillId: string): Promise<SkillLoadResult | undefined>;

  // List with pagination
  listSkills(options?: SkillListOptions): Promise<SkillListResult>;

  // Subscribe to changes
  subscribe(opts, cb): () => void;
}
```

The registry:

1. Normalizes skills from `@Skill` decorators or `skill()` helpers
2. Creates `SkillInstance` wrappers for each skill
3. Loads skill content (including from file/URL sources)
4. Indexes skills in the storage provider for search
5. Adopts skills from child registries (apps)
6. Validates tool availability when loading

## SkillSessionManager

The `SkillSessionManager` handles session-based tool authorization with multi-skill support:

```typescript
export class SkillSessionManager {
  // Get current session (from AsyncLocalStorage)
  getActiveSession(): SkillSessionState | undefined;

  // Activate a skill (adds to current session)
  activateSkill(skillId: string, content: SkillContent, loadResult: SkillLoadResult): SkillActivationResult;

  // Check tool authorization
  checkToolAuthorization(toolName: string): ToolAuthorizationResult;

  // Approve/deny tools dynamically
  approveTool(toolName: string): boolean;
  denyTool(toolName: string): boolean;

  // Set policy mode
  setPolicyMode(mode: SkillPolicyMode): void;
}
```

### Multi-Skill Sessions

When multiple skills are loaded in a session, their allowed tools are combined (union):

```text
Session State:
  activeSkills: Map<skillId, ActiveSkillInfo>
  allowedTools: Set<string> = union of all active skill tools
```

This allows workflows that span multiple skills while maintaining tool authorization.

## Tool Validation

Skills reference tools that may or may not be available. The `SkillToolValidator` handles this:

```typescript
interface ToolValidationResult {
  available: string[]; // Tools that exist and are accessible
  missing: string[]; // Tools that don't exist
  hidden: string[]; // Tools that exist but are hidden
  complete: boolean; // True if all required tools are available
}
```

### Validation Modes

Each skill can specify a `toolValidation` mode:

| Mode     | Behavior                                            |
| -------- | --------------------------------------------------- |
| `strict` | Fail initialization if any referenced tools missing |
| `warn`   | Log warnings but continue (default)                 |
| `ignore` | Skip validation entirely                            |

Registry-level options can also be configured:

- `defaultToolValidation`: Default mode for all skills
- `failOnInvalidSkills`: Fail entire registry if any skill fails validation

### Validation Flow

1. **At Initialization**: `SkillRegistry.validateAllTools()` is called after all registries are ready
2. **At Load Time**: `loadSkill` validates tools and includes availability info in the result
3. **Graceful Degradation**: When loading a skill with missing tools:
   - The skill is still returned
   - A warning is included in the response
   - `isComplete: false` indicates partial availability
   - LLM can decide how to proceed

## Search Algorithm

Skills are searched using TF-IDF with weighted terms:

| Field       | Weight |
| ----------- | ------ |
| description | 3x     |
| tags        | 2x     |
| tools       | 1x     |
| name        | 1x     |

Results are ranked by:

1. Relevance score (TF-IDF)
2. Priority field (higher = better)
3. Tool availability (complete skills ranked higher)

## Tool Authorization

The `ToolAuthorizationGuard` enforces skill-based tool restrictions:

```typescript
export class ToolAuthorizationGuard {
  // Check if tool is allowed in current session
  async checkAuthorization(toolName: string): Promise<ToolAuthorizationResult>;
}
```

### Policy Modes

| Mode         | Behavior                                    |
| ------------ | ------------------------------------------- |
| `strict`     | Block tools not in skill's allowlist        |
| `approval`   | Request human approval for unapproved tools |
| `permissive` | Allow with warning (logging only) - default |

### Authorization Flow

```mermaid
flowchart TD
  A[Tool Call] --> B{Session Active?}
  B -->|No| C[Allow - no skill context]
  B -->|Yes| D{Tool in allowedTools?}
  D -->|Yes| E[Allow]
  D -->|No| F{Tool dynamically approved?}
  F -->|Yes| E
  F -->|No| G{Policy Mode?}
  G -->|strict| H[Block]
  G -->|approval| I[Request Approval]
  G -->|permissive| J[Allow + Warn]
```

## Writing a Skill

### Class Style (with decorator)

```typescript
import { Skill, SkillContext } from '@frontmcp/sdk';

@Skill({
  name: 'review-pr',
  description: 'Review a GitHub pull request',
  instructions: `
    ## PR Review Process

    1. Fetch the PR details using github_get_pr
    2. Review the changed files using github_get_pr_files
    3. Add review comments using github_add_review_comment
    4. Submit the review using github_submit_review
  `,
  tools: [
    { name: 'github_get_pr', purpose: 'Fetch PR details', required: true },
    { name: 'github_get_pr_files', purpose: 'Get changed files' },
    { name: 'github_add_review_comment', purpose: 'Add inline comments' },
    { name: 'github_submit_review', purpose: 'Submit final review' },
  ],
  tags: ['github', 'code-review', 'quality'],
})
class ReviewPRSkill extends SkillContext {}
```

### Function Style (inline)

```typescript
import { skill } from '@frontmcp/sdk';

const DeployAppSkill = skill({
  name: 'deploy-app',
  description: 'Deploy application to production',
  instructions: { file: './skills/deploy-app.md' },
  tools: ['docker_build', 'docker_push', 'k8s_apply'],
  tags: ['deployment', 'devops'],
});
```

### Instruction Sources

Skills support three instruction sources:

1. **Inline string** - Embedded in the skill definition
2. **File path** - `{ file: './path/to/instructions.md' }`
3. **URL** - `{ url: 'https://example.com/workflow.md' }`

## Extending with External Providers

To implement a custom storage provider (e.g., for vector DB search):

```typescript
import { SkillLoadResult, SkillSearchResult, SkillStorageProvider } from '@frontmcp/sdk';

export class MyVectorDBProvider implements SkillStorageProvider {
  readonly type = 'vectordb' as const;

  async initialize(): Promise<void> {
    // Connect to vector DB
  }

  async search(query: string, options?: SkillSearchOptions): Promise<SkillSearchResult[]> {
    // Perform semantic search
    const embeddings = await this.embed(query);
    return this.vectorDB.search(embeddings, options?.topK ?? 10);
  }

  async load(skillId: string): Promise<SkillLoadResult | null> {
    // Load skill content from DB
  }

  async list(options?: SkillListOptions): Promise<SkillListResult> {
    // List skills with pagination
  }

  async count(options?: { tags?: string[] }): Promise<number> {
    // Count matching skills
  }
}
```

## Mermaid: Skill Flow

```mermaid
flowchart TD
  subgraph DISCOVER[Discovery Phase]
    A[LLM needs workflow guidance]
    B[searchSkills query]
    C[SkillRegistry.search]
    D[TF-IDF Matching]
    E[Tool Validation]
    F[Return ranked results]
    A --> B --> C --> D --> E --> F
  end

  subgraph LOAD[Load Phase]
    G[LLM selects skill]
    H[loadSkill skillId]
    I[SkillRegistry.loadSkill]
    J[Load Instructions]
    K[Validate Tools]
    L[Return SkillContent + warnings]
    G --> H --> I --> J --> K --> L
  end

  F --> G
  L --> M[LLM follows instructions using allowed tools]
```

## Mermaid: Authorization Flow

```mermaid
sequenceDiagram
  participant LLM
  participant Tool as Tool Handler
  participant Guard as AuthorizationGuard
  participant Session as SessionManager

  LLM->>Tool: Call github_get_pr
  Tool->>Guard: checkAuthorization("github_get_pr")
  Guard->>Session: getActiveSession()
  Session-->>Guard: SkillSessionState

  alt Tool in allowedTools
    Guard-->>Tool: {allowed: true, reason: "skill_allowlist"}
    Tool->>Tool: Execute
    Tool-->>LLM: Result
  else Tool not in allowedTools (strict mode)
    Guard-->>Tool: {allowed: false, reason: "not_in_allowlist"}
    Tool-->>LLM: ToolNotAllowedError
  else Tool not in allowedTools (approval mode)
    Guard-->>Tool: {allowed: false, requiresApproval: true}
    Tool->>LLM: Request human approval
  end
```

## Programmatic Access via DirectClient

Skills can be accessed programmatically using the DirectClient:

```typescript
import { connect } from '@frontmcp/sdk';

const client = await connect(scope);

// Search for skills
const searchResult = await client.searchSkills('code review', {
  tags: ['github'],
  limit: 10,
});

// Load skills
const loadResult = await client.loadSkills(['review-pr', 'merge-pr'], {
  format: 'full',
});

// List all skills
const listResult = await client.listSkills({
  sortBy: 'priority',
  sortOrder: 'desc',
});
```

See [DirectClient README](../direct/README.md) for complete API documentation.

## Notes for Contributors

- Keep skill instructions focused on a single workflow or domain
- Always include tool purposes for better discoverability and LLM understanding
- Test tool authorization with all three policy modes (strict, approval, permissive)
- Consider multi-skill scenarios when adding session features
- Use `hideFromDiscovery: true` for internal/utility skills that shouldn't appear in search
- Prefer inline instructions for static analysis and version control benefits
- Use file-based instructions for long, complex workflows to keep code readable
- Test skills with `toolValidation: 'strict'` during development to catch missing tool references early

## File Structure

```text
libs/sdk/src/
├── skill/
│   ├── index.ts                    # Public exports
│   ├── README.md                   # This file
│   ├── skill.registry.ts           # Main registry facade
│   ├── skill.instance.ts           # Skill wrapper class
│   ├── skill.events.ts             # Event emitter
│   ├── skill.utils.ts              # Normalization, loading utilities
│   ├── skill-validator.ts          # Tool validation
│   ├── skill-storage.interface.ts  # Storage provider interface
│   ├── skill-storage.factory.ts    # Provider factory
│   ├── providers/
│   │   └── memory-skill.provider.ts
│   ├── flows/
│   │   ├── index.ts
│   │   ├── search-skills.flow.ts
│   │   └── load-skill.flow.ts
│   ├── sep-2640/                                  ← MCP SEP-2640 conformance
│   │   ├── index.ts
│   │   ├── sep-2640.constants.ts
│   │   ├── sep-2640.uri.ts
│   │   ├── sep-2640.builders.ts
│   │   ├── sep-2640.resource-helpers.ts
│   │   └── resources/
│   │       ├── index.ts
│   │       ├── skill-md.resource.ts               ← skill://{+skillPath}/SKILL.md
│   │       └── skill-file.resource.ts             ← skill://{+skillPath}/{+filePath}
│   ├── session/
│   │   ├── index.ts
│   │   ├── skill-session.manager.ts
│   │   ├── skill-session.types.ts
│   │   └── skill-session-store.interface.ts
│   ├── guards/
│   │   ├── index.ts
│   │   └── tool-authorization.guard.ts
│   ├── hooks/
│   │   ├── index.ts
│   │   └── skill-tool.hook.ts
│   ├── errors/
│   │   ├── index.ts
│   │   ├── tool-not-allowed.error.ts
│   │   └── skill-validation.error.ts
│   └── __tests__/
│
├── common/
│   ├── decorators/skill.decorator.ts
│   ├── tokens/skill.tokens.ts
│   ├── metadata/skill.metadata.ts
│   ├── records/skill.record.ts
│   ├── entries/skill.entry.ts
│   └── interfaces/skill.interface.ts
```
