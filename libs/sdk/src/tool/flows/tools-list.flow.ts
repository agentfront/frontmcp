// tools/flows/list-tools.flow.ts
import { namespacedName } from '@frontmcp/utils';

import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  formatOutputSchemaForDescription,
  resolveOutputSchemaMode,
  resolveSchemaDescriptionFormat,
  resolveUndeclaredKeysPolicy,
  ToolEntry,
  withUndeclaredKeysAllowed,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';

import 'reflect-metadata';

import { internalZ as z } from '@frontmcp/lazy-zod';
import { ListToolsRequestSchema, ListToolsResultSchema, type AuthInfo } from '@frontmcp/protocol';
import type { AdapterPlatformType as AIPlatformType } from '@frontmcp/uipack/adapters';
import { isUIType, type UIType } from '@frontmcp/uipack/types';

import { callerClientProfile } from '../../answer';
import { personEntriesOf } from '../../app/person-entries.utils';
import { publiclyListedTools } from '../../auth/public-access.utils';
import { callSurfaceOf, isOfferedOnSurface } from '../../common/availability';
import { DEFAULT_TOOL_PAGINATION, type ToolPaginationOptions } from '../../common/types/options/pagination';
import { encodeOffsetCursor, parseOffsetCursor } from '../../common/utils/offset-cursor.utils';
import { lookupTool } from '../../common/utils/tool-lookup.utils';
import { InternalMcpError, InvalidInputError, InvalidMethodError } from '../../errors';
import { listHookSlicesOf } from '../../hooks/own-app-slices';
import { requestTextForLog } from '../../logger/request-text';
import { type Scope } from '../../scope/scope.instance';
import { isSkillsOnlyRequest } from '../../skill/skill-mode.utils';
import { enabledItems, SURFACE_META_KEY, surfaceHash, switchesOf } from '../../surface';
import { isListedByAuthorities } from '../../surface/entry-authorized';
import { hookOwnerIdOf } from '../../utils/lineage.utils';
import { toolOutputPolicies } from '../tool-output-policy';
import { isAppOnlyTool, knownPlatformOf, rendersAppPages } from '../ui/app-only-tools';
import { listedToolMeta } from '../ui/remote-page-link';
import { buildStaticWidgetUri, hasUIConfig } from '../ui/ui-shared';

const inputSchema = z.object({
  request: ListToolsRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = ListToolsResultSchema;

const stateSchema = z.object({
  cursor: z.string().optional(),
  // z.any() used because AuthInfo is an external type from @frontmcp/protocol that varies by SDK version
  // Non-optional for 'authorized' flows - transport layer ensures authInfo is always present
  authInfo: z.any() as z.ZodType<AuthInfo>,
  platformType: z.string().optional() as z.ZodType<AIPlatformType | undefined>,
  tools: z.array(
    z.object({
      appName: z.string(),
      tool: z.instanceof(ToolEntry),
    }),
  ),
  /** Every tool `findTools` collected, before any filter: names that collide here stay qualified. */
  foundTools: z
    .array(
      z.object({
        appName: z.string(),
        tool: z.instanceof(ToolEntry),
      }),
    )
    .optional(),
  resolvedTools: z.array(
    z.object({
      appName: z.string(),
      tool: z.instanceof(ToolEntry),
      finalName: z.string(),
    }),
  ),
});

/** Base response tool item from MCP SDK */
type BaseResponseToolItem = z.infer<typeof outputSchema>['tools'][number];

/** Extended response tool item that includes outputSchema (MCP spec supports this) */
type ResponseToolItem = BaseResponseToolItem & {
  outputSchema?: Record<string, unknown>;
  /**
   * Execution hints per MCP 2025-11-25 tasks spec.
   * Absence or `'forbidden'` means the tool MUST NOT be task-augmented.
   */
  execution?: {
    taskSupport?: 'required' | 'optional' | 'forbidden';
  };
};

// TODO: add support for session based tools
const plan = {
  pre: ['parseInput', 'ensureRemoteCapabilities'],
  execute: [
    'findTools',
    'filterByEnabled',
    'filterByAuthorities',
    'filterByPublicAccess',
    'filterByAppVisibility',
    // `files.toolsList: 'hide'`: a request that did not declare the files extension sees no tool that takes files
    'filterByFileSupport',
    'resolveConflicts',
  ],
  post: ['parseTools'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'tools:list-tools': FlowRunOptions<
      ToolsListFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'tools:list-tools' as const;
const { Stage } = FlowHooksOf('tools:list-tools');

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class ToolsListFlow extends FlowBase<typeof name> {
  /** Each app's list hooks run on that app's tools only (BC2-042). */
  static override readonly listHookSlices = listHookSlicesOf(['tools', 'resolvedTools'], (item, scope) => {
    const entry = (item as { tool?: ToolEntry }).tool;
    return entry ? hookOwnerIdOf(scope.tools.lineageOf(entry as never) ?? [], entry.owner) : undefined;
  });

  logger = this.scopeLogger.child('ToolsListFlow');

  /** The names hooks asked `removeTool` to leave out before the tools were found, applied when `findTools` finds them. */
  private readonly removedBeforeFound = new Set<string>();
  /** The tools `removeTool` left out: those its name matched among the tools its hook was given. */
  private readonly removedTools = new Set<ToolEntry>();

  private sample<T>(arr: T[], n = 5): T[] {
    return arr.slice(0, n);
  }

  /**
   * Determine if pagination should be applied based on tool count and config.
   */
  private shouldPaginate(toolCount: number, config?: ToolPaginationOptions): boolean {
    // No config means use auto mode
    if (!config) {
      // Auto mode: paginate only if toolCount exceeds default threshold
      return toolCount > DEFAULT_TOOL_PAGINATION.autoThreshold;
    }

    const mode = config.mode ?? 'auto';

    // Explicit false disables pagination
    if (mode === false) return false;

    // Explicit true always enables pagination
    if (mode === true) return true;

    // 'auto' mode: paginate if tool count exceeds threshold
    const threshold = config.autoThreshold ?? DEFAULT_TOOL_PAGINATION.autoThreshold;
    return toolCount > threshold;
  }

  /** The UI machinery the listing of a tool with a UI uses, loaded only when one is listed. */
  private async loadToolUIRenderer() {
    await this.scope.toolUI?.load();
    return import('../ui/ui-render.js');
  }

  /** The hash of every tool name this listing shows, remembered as the session's surface when a client listed. */
  private recordSurface(names: readonly string[]): string {
    const internal = (this.rawInput as { ctx?: { internalCall?: boolean } } | undefined)?.ctx?.internalCall === true;
    const sessionId = internal ? undefined : this.state.authInfo?.sessionId;
    return this.scope.surface?.recordToolList(sessionId, names) ?? surfaceHash(names);
  }

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: any;
    let ctx: { authInfo?: AuthInfo } | undefined;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
      ctx = inputData.ctx as { authInfo?: AuthInfo } | undefined;
    } catch (e) {
      throw new InvalidInputError('Invalid request format', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'tools/list') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'tools/list');
    }

    // Extract authInfo - required for 'authorized' flows (transport layer ensures it's present)
    const authInfo = ctx?.authInfo;
    if (!authInfo) {
      throw new InternalMcpError(
        'AuthInfo missing in tools/list for authorized flow - this should never happen',
        'AUTH_INFO_MISSING',
      );
    }

    const sessionId = authInfo.sessionId;

    // Get platform type: first check sessionIdPayload (detected from user-agent),
    // then what the request itself says of its client (2026-07-28),
    // then fall back to notification service (detected from MCP clientInfo),
    // finally default to 'unknown'
    const platformType: AIPlatformType =
      authInfo.sessionIdPayload?.platformType ??
      this.tryGetContext()?.platformType ??
      (sessionId ? this.scope.notifications?.getPlatformType(sessionId, authInfo) : undefined) ??
      'unknown';

    this.logger.verbose(`parseInput: detected platform=${platformType}`);

    const cursor = params?.cursor;
    if (cursor) this.logger.verbose(`parseInput: cursor=${requestTextForLog(cursor)}`);
    this.state.set({ cursor, authInfo, platformType });
    this.logger.verbose('parseInput:done');
  }

  /**
   * Ensure remote app capabilities are loaded before listing tools.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');

    // Get all apps from all app registries (same approach as ToolRegistry.initialize)
    // This finds remote apps that may be in parent scopes
    const appRegistries = this.scope.providers.getRegistries('AppRegistry');
    const remoteApps: Array<{ id: string; ensureCapabilitiesLoaded?: () => Promise<void> }> = [];

    for (const appRegistry of appRegistries) {
      const apps = appRegistry.getApps();
      for (const app of apps) {
        if (app.isRemote) {
          remoteApps.push(app);
        }
      }
    }

    this.logger.verbose(
      `ensureRemoteCapabilities: found ${remoteApps.length} remote app(s) across ${appRegistries.length} registries`,
    );

    if (remoteApps.length === 0) {
      this.logger.verbose('ensureRemoteCapabilities:skip (no remote apps)');
      return;
    }

    // Trigger capability loading for all remote apps in parallel
    const loadPromises = remoteApps.map(async (app) => {
      // Check if app has ensureCapabilitiesLoaded method (remote apps do)
      if ('ensureCapabilitiesLoaded' in app && typeof app.ensureCapabilitiesLoaded === 'function') {
        try {
          await app.ensureCapabilitiesLoaded();
        } catch (error) {
          this.logger.warn(`Failed to load capabilities for remote app ${app.id}: ${(error as Error).message}`);
        }
      }
    });

    await Promise.all(loadPromises);
    this.logger.verbose('ensureRemoteCapabilities:done');
  }

  @Stage('findTools')
  async findTools() {
    this.logger.verbose('findTools:start');

    try {
      // Check for skills-only mode - return empty tools array
      const { authInfo } = this.state.required;
      if (isSkillsOnlyRequest(authInfo, this.tryGetContext())) {
        this.logger.verbose('findTools: skills-only mode - returning empty tools array');
        this.state.set('tools', []);
        this.logger.verbose('findTools:done (skills-only mode)');
        return;
      }

      const apps = this.scope.apps.getApps();
      this.logger.verbose(`findTools: discovered ${apps.length} app(s)`);

      const tools: Array<{ appName: string; tool: ToolEntry }> = [];
      const seenToolIds = new Set<string>();

      // Session clients report elicitation support at initialize. Under 2026-07-28 elicitation goes through
      // input requests (or fails with -32021), so the fallback sendElicitationResult tool is never listed.
      const usesInputRequests = this.tryGetContext()?.getMrtrExchange() !== undefined;
      const supportsElicitation = usesInputRequests || authInfo.sessionIdPayload?.supportsElicitation;

      // Get tools appropriate for this client's elicitation support
      // `availableWhen.surface`: leave out tools not offered to the surface this listing is for.
      const callSurface = callSurfaceOf((this.rawInput as { ctx?: unknown } | undefined)?.ctx);
      const scopeTools = this.scope.tools
        .getToolsForListing(supportsElicitation)
        .filter((tool) => isOfferedOnSurface(tool.metadata.availableWhen, callSurface));
      this.logger.verbose(`findTools: scope tools=${scopeTools.length}`);

      for (const tool of scopeTools) {
        // Deduplicate tools by owner + name combination
        // This prevents the same tool from being registered twice while allowing
        // different owners to have tools with the same name (for conflict resolution)
        const toolId = `${tool.owner.id}:${tool.fullName || tool.metadata.id || tool.metadata.name}`;
        if (!seenToolIds.has(toolId)) {
          seenToolIds.add(toolId);
          tools.push({ appName: tool.owner.id, tool });
        }
      }

      // A name of this server's own stays the one a call by it reaches
      const { tools: personTools } = await personEntriesOf(this.scope, authInfo);
      for (const tool of personTools) {
        if (!lookupTool(this.scope, tool.fullName)) tools.push({ appName: tool.owner.id, tool });
      }

      this.logger.verbose(`findTools: total tools collected=${tools.length}`);
      if (tools.length === 0) {
        this.logger.warn('findTools: no tools found across apps');
      }

      this.state.set(
        'tools',
        tools.filter(({ tool }) => !toolNamesOf(tool).some((name) => this.removedBeforeFound.has(name))),
      );
      this.state.set('foundTools', tools);
      this.logger.verbose('findTools:done');
    } catch (error) {
      this.logger.error('findTools: failed to collect tools', error);
      throw error;
    }
  }

  /** Leave out the tools whose `enabled` (their own, or the server's for them) is off for this request. */
  @Stage('filterByEnabled')
  async filterByEnabled() {
    const { tools } = this.state.required;
    this.state.set(
      'tools',
      await enabledItems(tools, ({ tool }) => switchesOf(this.scope, 'tools', tool), this.tryGetContext(), this.logger),
    );
  }

  /**
   * Filter tools by entry-level authorities (RBAC/ABAC/ReBAC).
   * Removes tools the current user is not authorized to see, a tool whose policy throws, and every tool
   * with authorities while no engine is configured to check them.
   * Hookable: developers can use Will/Did/Around on 'filterByAuthorities'.
   */
  @Stage('filterByAuthorities')
  async filterByAuthorities() {
    this.logger.verbose('filterByAuthorities:start');
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    const tools = this.state.required.tools;
    const authInfo = (this.state.authInfo ?? {}) as Record<string, unknown>;

    const filtered = await Promise.all(
      tools.map(async (item) => {
        const metadata = item.tool.metadata as unknown as Record<string, unknown>;
        const authorities = metadata['authorities'];
        if (!authorities) return item;
        if (!engine || !ctxBuilder) return null;

        const listed = await isListedByAuthorities(
          engine,
          ctxBuilder,
          authorities as import('@frontmcp/auth').AuthoritiesMetadata,
          authInfo,
          item.tool.fullName || item.tool.name,
          this.logger,
        );
        return listed ? item : null;
      }),
    );

    const authorized = filtered.filter((item): item is (typeof tools)[number] => item !== null);
    this.logger.verbose(`filterByAuthorities: ${tools.length} → ${authorized.length} tools`);
    this.state.set('tools', authorized);
    this.logger.verbose('filterByAuthorities:done');
  }

  /** An anonymous caller sees only the tools `publicAccess` lists. */
  @Stage('filterByPublicAccess')
  async filterByPublicAccess() {
    const { tools } = this.state.required;
    this.state.set('tools', await publiclyListedTools(this.scope, this.state.authInfo, tools, ({ tool }) => tool));
  }

  /**
   * Leave a tool out of this listing, by its listed or its own name: for a hook on any stage up to `parseTools`.
   * Once the tools are found it removes the matching tools among those its hook was given (an app's hook, its app's
   * tools), so another app's tool of that name stays listed.
   */
  removeTool(name: string): void {
    const { tools, resolvedTools } = this.state;
    if (!tools && !resolvedTools) {
      this.removedBeforeFound.add(name);
      return;
    }
    for (const { tool } of tools ?? []) if (toolNamesOf(tool).includes(name)) this.removedTools.add(tool);
    for (const { tool, finalName } of resolvedTools ?? []) {
      if (finalName === name || toolNamesOf(tool).includes(name)) this.removedTools.add(tool);
    }
    if (tools)
      this.state.set(
        'tools',
        tools.filter(({ tool }) => !this.removedTools.has(tool)),
      );
    if (resolvedTools) {
      this.state.set(
        'resolvedTools',
        resolvedTools.filter(({ tool }) => !this.removedTools.has(tool)),
      );
    }
  }

  /** A tool for the MCP Apps page only (`_meta.ui.visibility: ['app']`) is listed only to a client that renders it. */
  @Stage('filterByAppVisibility')
  async filterByAppVisibility() {
    const { authInfo } = this.state;
    const sessionId = authInfo?.sessionId;
    const callerPlatform = knownPlatformOf(
      this.tryGetContext()?.platformType,
      sessionId ? this.scope.notifications?.getPlatformType(sessionId, authInfo) : undefined,
      authInfo?.sessionIdPayload?.platformType,
    );
    if (rendersAppPages(callerPlatform, authInfo)) return;
    this.state.set(
      'tools',
      this.state.required.tools.filter(({ tool }) => !isAppOnlyTool(tool.metadata)),
    );
  }

  @Stage('filterByFileSupport')
  async filterByFileSupport() {
    if (this.scope.files?.settings.toolsList !== 'hide') return;
    const [{ declaresFilesExtension }, { hasFileArguments }] = await Promise.all([
      import('../../files/files-declaration.js'),
      import('../../files/file-schema.js'),
    ]);
    if (declaresFilesExtension((this.rawInput as { ctx?: unknown } | undefined)?.ctx)) return;
    this.state.set(
      'tools',
      this.state.required.tools.filter(({ tool }) => !hasFileArguments(tool.getInputJsonSchema())),
    );
  }

  @Stage('resolveConflicts')
  async resolveConflicts() {
    this.logger.verbose('resolveConflicts:start');

    try {
      const found = this.state.required.tools;

      const counts = new Map<string, number>();
      for (const { tool } of this.state.foundTools ?? found) {
        const baseName = tool.metadata.id ?? tool.metadata.name;
        counts.set(baseName, (counts.get(baseName) ?? 0) + 1);
      }

      const conflicts = new Set<string>([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));

      if (conflicts.size > 0) {
        const preview = this.sample(Array.from(conflicts)).join(', ');
        const extra = conflicts.size > 5 ? `, +${conflicts.size - 5} more` : '';
        this.logger.warn(`resolveConflicts: ${conflicts.size} name conflict(s) detected: ${preview}${extra}`);
      } else {
        this.logger.verbose('resolveConflicts: no name conflicts detected');
      }

      const resolved = found.map(({ appName, tool }) => {
        const baseName = tool.metadata.id ?? tool.metadata.name;
        const finalName = conflicts.has(baseName) ? namespacedName(appName, baseName) : baseName;
        return { appName, tool, finalName };
      });

      this.state.set('resolvedTools', resolved);
      this.logger.verbose('resolveConflicts:done');
    } catch (error) {
      this.logger.error('resolveConflicts: failed to resolve conflicts', error);
      throw error;
    }
  }

  @Stage('parseTools')
  async parseTools() {
    this.logger.verbose('parseTools:start');

    try {
      const allResolved = this.state.required.resolvedTools;
      const platformType = this.state.platformType ?? 'unknown';

      // Get pagination config from scope metadata
      const paginationConfig = this.scope.metadata.pagination?.tools;

      // Determine if pagination should apply
      const usePagination = this.shouldPaginate(allResolved.length, paginationConfig);

      // Sort tools by finalName for stable ordering across pagination requests.
      // This ensures cursor-based pagination returns consistent results.
      const sortedResolved = [...allResolved].sort((a, b) => a.finalName.localeCompare(b.finalName));

      // Calculate page boundaries
      let resolved = sortedResolved;
      let nextCursor: string | undefined;

      if (usePagination) {
        const cursor = this.state.cursor;
        const offset = cursor ? parseOffsetCursor(cursor) : 0;
        const pageSize = paginationConfig?.pageSize ?? DEFAULT_TOOL_PAGINATION.pageSize;

        // Validate offset is within bounds
        if (offset > sortedResolved.length) {
          throw new InvalidInputError(
            `Invalid pagination cursor: offset ${offset} exceeds total tool count ${sortedResolved.length}`,
          );
        }

        // Slice to current page
        resolved = sortedResolved.slice(offset, offset + pageSize);

        // Generate nextCursor if more tools remain
        const nextOffset = offset + pageSize;
        if (nextOffset < sortedResolved.length) {
          nextCursor = encodeOffsetCursor(nextOffset);
        }

        this.logger.verbose(
          `parseTools: pagination active - offset=${offset}, pageSize=${pageSize}, ` +
            `returning ${resolved.length}/${sortedResolved.length} tools` +
            (nextCursor ? `, nextCursor=${nextCursor}` : ''),
        );
      }

      // All platforms now use ui/* keys per the MCP Apps specification

      const uiRenderer = resolved.some(({ tool }) => hasUIConfig(tool.metadata))
        ? await this.loadToolUIRenderer()
        : undefined;

      // A client that gets text answers only (`clients` profile `structured: 'text'`) is listed no outputSchema
      const listsOutputSchemas =
        callerClientProfile(this.scope.metadata.clients, {
          context: this.tryGetContext(),
          authInfo: this.state.authInfo,
          notifications: this.scope.notifications,
        })?.structured !== 'text';

      const tools: ResponseToolItem[] = resolved.map(({ finalName, tool }) => {
        const inputSchema = (tool.getInputJsonSchema() ?? {
          type: 'object',
          properties: {},
        }) as ResponseToolItem['inputSchema'];

        const item: ResponseToolItem = {
          name: finalName,
          ...(tool.metadata.title && { title: tool.metadata.title }),
          description: tool.metadata.description,
          annotations: tool.metadata.annotations,
          ...(tool.metadata.icons && { icons: tool.metadata.icons }),
          inputSchema,
          ...(tool.metadata._meta && { _meta: listedToolMeta(tool, this.scope) }),
        };

        // Expose execution.taskSupport per MCP 2025-11-25 tasks spec so clients
        // know whether the tool may/must/must-not be invoked as a task.
        const taskSupport = tool.metadata.execution?.taskSupport;
        if (taskSupport) {
          item.execution = { taskSupport };
        }

        // Expose the output schema per the resolved mode (Tool > App > server; default
        // 'definition'). 'definition'/'both' advertise it as item.outputSchema;
        // 'description'/'both' fold a readable rendering into the description; 'none' skips it.
        const outputPolicies = toolOutputPolicies(tool, this.scope);
        const schemaMode = resolveOutputSchemaMode(...outputPolicies);

        if ((schemaMode === 'definition' || schemaMode === 'both') && listsOutputSchemas) {
          // getRawOutputSchema() returns the explicit rawOutputSchema (OpenAPI / remote
          // passthrough) or a JSON Schema derived from the declared Zod-shape, z.object() or
          // union-of-objects outputSchema (elicitation-extended when elicitation is enabled).
          const rawOutput = tool.getRawOutputSchema();
          if (rawOutput) {
            // MCP spec requires outputSchema to have type: 'object' at the top level.
            // Strip non-compliant schemas to prevent a single tool from breaking the entire tools/list response.
            const schema = rawOutput as Record<string, unknown>;
            if (schema['type'] === 'object') {
              // An answer that keeps undeclared keys must still validate against the listed schema
              const keepsUndeclaredKeys = resolveUndeclaredKeysPolicy(...outputPolicies) === 'keep';
              item.outputSchema = (
                keepsUndeclaredKeys ? withUndeclaredKeysAllowed(schema) : schema
              ) as typeof item.outputSchema;
            } else {
              this.logger.warn(
                `parseTools: tool "${finalName}" has outputSchema without type: 'object' — stripping to maintain MCP compliance`,
              );
            }
          }
        }

        if (schemaMode === 'description' || schemaMode === 'both') {
          // Use the clean (non-elicitation-extended) schema for the human-readable description.
          const outputJsonSchema = tool.getOutputJsonSchema();
          if (outputJsonSchema) {
            const format = resolveSchemaDescriptionFormat(...outputPolicies);
            item.description = (item.description ?? '') + formatOutputSchemaForDescription(outputJsonSchema, format);
          }
        }

        // Add _meta for tools with UI configuration
        // All platforms use ui/* keys per the MCP Apps specification
        if (hasUIConfig(tool.metadata)) {
          const uiConfig = tool.metadata.ui;
          if (!uiConfig) {
            // This should never happen if hasUIConfig returned true
            return item;
          }

          // Get manifest info from registry (if available)
          // Type guard: verify scope has toolUI with required methods before accessing
          const isValidScope = (obj: unknown): obj is Scope => {
            return (
              obj !== null &&
              typeof obj === 'object' &&
              'toolUI' in obj &&
              typeof (obj as { toolUI?: unknown }).toolUI === 'object' &&
              (obj as { toolUI?: unknown }).toolUI !== null &&
              typeof (obj as { toolUI: { getManifest?: unknown } }).toolUI.getManifest === 'function' &&
              typeof (obj as { toolUI: { detectUIType?: unknown } }).toolUI.detectUIType === 'function'
            );
          };

          if (!isValidScope(this.scope)) {
            this.logger.warn(`parseTools: toolUI not available in scope for ${finalName}`);
            return item;
          }
          const scope = this.scope;

          // Get manifest and detect UI type with error handling
          let manifest;
          let detectedType: string;
          try {
            manifest = scope.toolUI.getManifest(tool.fullName);
            detectedType = scope.toolUI.detectUIType(uiConfig.template, uiConfig);
          } catch (error) {
            this.logger.warn(`parseTools: failed to access toolUI for ${finalName}`, error);
            return item;
          }

          // Use centralized type guard from @frontmcp/ui/types
          const uiType: UIType = manifest?.uiType ?? (isUIType(detectedType) ? detectedType : 'auto');

          // Build meta keys — all platforms use ui/* namespace per MCP Apps specification
          const meta: Record<string, unknown> = {};
          const isExtApps = platformType === 'ext-apps';

          // Use custom resourceUri from config if provided, otherwise auto-generate
          const { toolUI } = scope;
          const isOwnName = toolUI.registeredToolName(finalName) === toolUI.registeredToolName(tool.fullName);
          const widgetName = isOwnName ? finalName : tool.fullName;
          const widgetUri = uiConfig.resourceUri || buildStaticWidgetUri(widgetName);
          // The `_meta.ui` fields the tool declares itself, such as `visibility`, are kept
          const declaredUiMeta = tool.metadata._meta?.['ui'];
          const ownUiMeta = typeof declaredUiMeta === 'object' && declaredUiMeta !== null ? declaredUiMeta : {};

          // Copy widget sizing hints (preferredHeight / minHeight / maxHeight /
          // aspectRatio / autoResize) onto the nested _meta.ui object. Read straight
          // from uiConfig — same place CSP is sourced — NOT from the manifest, which
          // never carries these fields. Emitted for all platforms so hosts that read
          // sizing from tools/list (rather than __mcpWidgetSizing) get the same hints,
          // including an explicit `autoResize: false` opt-out.
          const applySizingMeta = (uiMeta: Record<string, unknown>): void => {
            if (uiConfig.preferredHeight !== undefined) uiMeta['preferredHeight'] = uiConfig.preferredHeight;
            if (uiConfig.minHeight !== undefined) uiMeta['minHeight'] = uiConfig.minHeight;
            if (uiConfig.maxHeight !== undefined) uiMeta['maxHeight'] = uiConfig.maxHeight;
            if (uiConfig.aspectRatio !== undefined) uiMeta['aspectRatio'] = uiConfig.aspectRatio;
            if (uiConfig.autoResize !== undefined) uiMeta['autoResize'] = uiConfig.autoResize;
          };

          if (isExtApps) {
            // MCP Apps specification — nested _meta.ui object per spec
            const uiMeta: Record<string, unknown> = { ...ownUiMeta, resourceUri: widgetUri };

            // Add CSP from tool UI config
            if (uiConfig.csp) {
              uiMeta['csp'] = uiConfig.csp;
            }

            // Add widget capabilities if configured (for ext-apps initialization)
            if (uiConfig.widgetCapabilities) {
              const capabilities: { tools?: { listChanged?: boolean }; supportsPartialInput?: boolean } = {};

              if (uiConfig.widgetCapabilities.toolListChanged !== undefined) {
                capabilities.tools = { listChanged: uiConfig.widgetCapabilities.toolListChanged };
              }
              if (uiConfig.widgetCapabilities.supportsPartialInput !== undefined) {
                capabilities.supportsPartialInput = uiConfig.widgetCapabilities.supportsPartialInput;
              }

              if (Object.keys(capabilities).length > 0) {
                uiMeta['capabilities'] = capabilities;
              }
            }

            applySizingMeta(uiMeta);

            meta['ui'] = uiMeta;

            // Additional FrontMCP extension keys (outside ui namespace)
            if (manifest) {
              meta['frontmcp/type'] = manifest.uiType;
              if (uiConfig.resourceMode === 'cdn') meta['frontmcp/cdn'] = uiRenderer?.buildCDNInfoForUIType(uiType);
              meta['frontmcp/displayMode'] = manifest.displayMode;
            }
          } else {
            // Generic MCP clients (Claude, Cursor, etc.) — nested _meta.ui object per spec
            const uiMeta: Record<string, unknown> = { ...ownUiMeta, resourceUri: widgetUri };

            // Add CSP from tool UI config
            if (uiConfig.csp) {
              uiMeta['csp'] = uiConfig.csp;
            }

            applySizingMeta(uiMeta);

            meta['ui'] = uiMeta;

            // Add invocation status if configured
            if (uiConfig.invocationStatus?.invoking) {
              meta['ui/toolInvocation/invoking'] = uiConfig.invocationStatus.invoking;
            }
            if (uiConfig.invocationStatus?.invoked) {
              meta['ui/toolInvocation/invoked'] = uiConfig.invocationStatus.invoked;
            }

            // Additional FrontMCP extension keys (outside ui namespace)
            if (manifest) {
              meta['frontmcp/type'] = manifest.uiType;
              if (uiConfig.resourceMode === 'cdn') meta['frontmcp/cdn'] = uiRenderer?.buildCDNInfoForUIType(uiType);
              meta['frontmcp/displayMode'] = manifest.displayMode;
            } else if (uiConfig.template) {
              meta['frontmcp/type'] = uiType;
            }
          }

          // What ChatGPT says while the tool runs, and after it
          if (isExtApps || platformType === 'openai') {
            const { invoking, invoked } = uiConfig.invocationStatus ?? {};
            if (invoking) meta['openai/toolInvocation/invoking'] = invoking;
            if (invoked) meta['openai/toolInvocation/invoked'] = invoked;
          }

          // OpenAI Apps SDK: whether the widget may call tools itself (`window.openai.callTool`)
          if (uiConfig.widgetAccessible !== undefined) {
            meta['openai/widgetAccessible'] = uiConfig.widgetAccessible;
          }

          item._meta = { ...item._meta, ...meta };
        }

        return item;
      });

      const preview = this.sample(tools.map((t) => t.name)).join(', ');
      const extra = tools.length > 5 ? `, +${tools.length - 5} more` : '';
      this.logger.verbose(`parseTools: prepared ${tools.length} tool descriptor(s): ${preview}${extra}`);

      const surface = this.recordSurface(sortedResolved.map(({ finalName }) => finalName));
      this.respond({ tools, ...(nextCursor && { nextCursor }), _meta: { [SURFACE_META_KEY]: surface } });
      this.logger.verbose('parseTools: response sent');
      this.logger.verbose('parseTools:done');
    } catch (error) {
      if (error instanceof FlowControl) throw error;
      this.logger.error('parseTools: failed to parse tools', error);
      throw error;
    }
  }
}

/** The names `removeTool` matches a tool by, besides the name the listing gives it. */
function toolNamesOf(tool: ToolEntry): string[] {
  return [tool.fullName, tool.metadata.id ?? tool.metadata.name];
}
