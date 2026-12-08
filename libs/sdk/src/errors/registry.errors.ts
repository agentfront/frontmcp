import { InternalMcpError } from './mcp.error';

/**
 * Thrown when a registry definition is not found by token.
 */
export class RegistryDefinitionNotFoundError extends InternalMcpError {
  constructor(registryName: string, tokenName: string) {
    super(`[${registryName}] Definition not found for token "${tokenName}"`, 'REGISTRY_DEFINITION_NOT_FOUND');
  }
}

/**
 * Thrown when a registry graph entry is not found by token.
 */
export class RegistryGraphEntryNotFoundError extends InternalMcpError {
  constructor(registryName: string, tokenName: string) {
    super(`[${registryName}] Graph entry not found for token "${tokenName}"`, 'REGISTRY_GRAPH_ENTRY_NOT_FOUND');
  }
}

/**
 * Thrown when a dependency referenced in a registry is not registered.
 */
export class RegistryDependencyNotRegisteredError extends InternalMcpError {
  constructor(entityType: string, tokenName: string, depName: string) {
    super(
      `${entityType} "${tokenName}" depends on "${depName}", which is not registered`,
      'REGISTRY_DEPENDENCY_NOT_REGISTERED',
    );
  }
}

/**
 * Thrown when a registry entry has an invalid or unsupported kind.
 */
export class InvalidRegistryKindError extends InternalMcpError {
  constructor(entityType: string, kind?: string) {
    super(kind ? `Invalid ${entityType} kind: "${kind}"` : `Invalid ${entityType} kind`, 'INVALID_REGISTRY_KIND');
  }
}

/**
 * Thrown when name disambiguation exceeds max attempts.
 */
export class NameDisambiguationError extends InternalMcpError {
  constructor(candidate: string, maxAttempts: number) {
    super(`Failed to disambiguate name "${candidate}" after ${maxAttempts} attempts`, 'NAME_DISAMBIGUATION_FAILED');
  }
}

/**
 * Thrown when a registry entry fails validation (missing required property).
 */
export class EntryValidationError extends InternalMcpError {
  constructor(entryType: string, details: string) {
    super(`${entryType} entry validation failed: ${details}`, 'ENTRY_VALIDATION_FAILED');
  }
}

/**
 * Thrown when a tool registered at runtime takes a name another tool in the scope already has.
 */
export class ToolNameConflictError extends InternalMcpError {
  constructor(toolName: string) {
    super(`A tool named "${toolName}" is already registered`, 'TOOL_NAME_CONFLICT');
  }
}

/**
 * Thrown at startup, or when a tool is registered at runtime, when two tools could not be told apart by name: one's
 * name is the other's full name `owner.name`, two share one full name, or a name two apps share gives a full name
 * longer than MCP allows.
 */
export class ToolNameCollisionError extends InternalMcpError {
  readonly collisions: string[];

  constructor(collisions: string[]) {
    super(`Tool name collision: ${collisions.join('; ')}. Rename one of the tools.`, 'TOOL_NAME_COLLISION');
    this.collisions = collisions;
  }
}

/**
 * Thrown at startup, or when a tool is registered at runtime, when a tool alias (`@Tool({ aliases })`) is also a
 * tool's name or another tool's alias in the server.
 */
export class ToolAliasConflictError extends InternalMcpError {
  readonly conflicts: string[];

  constructor(conflicts: string[]) {
    super(
      `Tool alias conflict: ${conflicts.join('; ')}. Give each alias to one tool, and never use a tool's name as one.`,
      'TOOL_ALIAS_CONFLICT',
    );
    this.conflicts = conflicts;
  }
}

/**
 * Thrown when an app's id is the owner id server-level entries (`@FrontMcp({ tools, resources })`) are
 * listed under, which would make an app tool and a server tool of the same name indistinguishable.
 */
export class ReservedAppIdError extends InternalMcpError {
  constructor(appId: string) {
    super(
      `App id "${appId}" is reserved while @FrontMcp declares tools or resources: a server-level entry ` +
        `named like an app's is listed as "${appId}:<name>". Give the app another id.`,
      'RESERVED_APP_ID',
    );
  }
}

/**
 * Thrown when two `App.esm()` / `App.remote()` apps resolve to one id, which would make their entries
 * replace each other in the lists.
 */
export class DuplicateAppIdError extends InternalMcpError {
  constructor(appId: string) {
    super(
      `Two apps share the id "${appId}": give each App.esm() / App.remote() its own \`name\` or \`namespace\`, ` +
        'and each lazy app its own `id` or `name`.',
      'DUPLICATE_APP_ID',
    );
  }
}

/**
 * Thrown when a flow is not registered in the flow registry.
 */
export class FlowNotRegisteredError extends InternalMcpError {
  constructor(flowName: string) {
    super(`Flow "${flowName}" is not registered`, 'FLOW_NOT_REGISTERED');
  }
}

/**
 * Thrown when a flow class is registered under the name another class already has (BC2-012).
 */
export class FlowNameConflictError extends InternalMcpError {
  constructor(flowName: string, registered: string, replacing: string) {
    super(
      `Flow "${flowName}" is already registered by ${registered}, so ${replacing} cannot take its name. ` +
        'Give the flow a name of its own, or hook the stages of the registered one.',
      'FLOW_NAME_CONFLICT',
    );
  }
}

/** Thrown at startup when one flow class is registered for two owners (two apps, or an app and the server). */
export class FlowOwnerConflictError extends InternalMcpError {
  constructor(flowName: string, registeredOwner: string, replacingOwner: string) {
    super(
      `Flow "${flowName}" is already registered for ${registeredOwner}, so ${replacingOwner} cannot register it too. ` +
        "A flow runs with one owner's providers and plugin hooks: declare it in one place, or give each owner a " +
        'flow of its own.',
      'FLOW_OWNER_CONFLICT',
    );
  }
}

/**
 * Thrown when a hook has an unsupported owner kind.
 */
export class UnsupportedHookOwnerKindError extends InternalMcpError {
  constructor(kind: string) {
    super(`Unsupported hook owner kind: "${kind}"`, 'UNSUPPORTED_HOOK_OWNER_KIND');
  }
}

/**
 * Thrown at startup when the `before` / `after` options of the hooks on one stage order each other in a cycle.
 */
export class HookOrderCycleError extends InternalMcpError {
  /** The hooks in the cycle, in the order their constraints chain them, as `name.method`. */
  readonly hooks: string[];

  constructor(flow: string, type: string, stage: string, hooks: string[]) {
    super(
      `The before/after options of the ${type} hooks on '${stage}' of '${flow}' form a cycle: ` +
        `${[...hooks, hooks[0]].join(' → ')}. Remove one of these constraints.`,
      'HOOK_ORDER_CYCLE',
    );
    this.hooks = hooks;
  }
}
