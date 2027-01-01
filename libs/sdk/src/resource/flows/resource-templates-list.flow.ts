// file: libs/sdk/src/resource/flows/resource-templates-list.flow.ts

import { namespacedName } from '@frontmcp/utils';

import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  ResourceEntry,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';

import 'reflect-metadata';

import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  type ResourceTemplate,
} from '@frontmcp/protocol';

import { annotationsForClient, callerClientProfile, type ClientNameSources } from '../../answer';
import { callerOfInput, personEntriesOf } from '../../app/person-entries.utils';
import { callSurfaceOf, isOfferedOnSurface } from '../../common/availability';
import { InvalidInputError, InvalidMethodError } from '../../errors';
import { listHookSlicesOf } from '../../hooks/own-app-slices';
import { requestTextForLog } from '../../logger/request-text';
import { enabledItems, SURFACE_META_KEY, surfaceHash, switchesOf } from '../../surface';
import { isListedByAuthorities } from '../../surface/entry-authorized';
import { appOwnerIdOf } from '../../utils/lineage.utils';
import { publicResourceFilter } from '../resource-public-access';

const inputSchema = z.object({
  request: ListResourceTemplatesRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = ListResourceTemplatesResultSchema;

const stateSchema = z.object({
  cursor: z.string().optional(),
  templates: z.array(
    z.object({
      ownerName: z.string(),
      template: z.instanceof(ResourceEntry),
    }),
  ),
  resolvedTemplates: z.array(
    z.object({
      ownerName: z.string(),
      template: z.instanceof(ResourceEntry),
      finalName: z.string(),
    }),
  ),
});

type ResponseTemplateItem = ResourceTemplate;

const plan = {
  pre: ['parseInput', 'ensureRemoteCapabilities'],
  execute: ['findTemplates', 'filterByEnabled', 'filterByAuthorities', 'filterByPublicAccess', 'resolveConflicts'],
  post: ['parseTemplates'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'resources:list-resource-templates': FlowRunOptions<
      ResourceTemplatesListFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'resources:list-resource-templates' as const;
const { Stage } = FlowHooksOf('resources:list-resource-templates');

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class ResourceTemplatesListFlow extends FlowBase<typeof name> {
  /** Each app's list hooks run on that app's templates only (BC2-042). */
  static override readonly listHookSlices = listHookSlicesOf(['templates', 'resolvedTemplates'], (item, scope) => {
    const entry = (item as { template?: ResourceEntry }).template;
    return entry ? appOwnerIdOf(scope.resources.lineageOf(entry as never) ?? [], entry.owner) : undefined;
  });

  logger = this.scopeLogger.child('ResourceTemplatesListFlow');

  private sample<T>(arr: T[], n = 5): T[] {
    return arr.slice(0, n);
  }

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: any;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
    } catch (e) {
      throw new InvalidInputError('Invalid request format', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'resources/templates/list') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'resources/templates/list');
    }

    const cursor = params?.cursor;
    if (cursor) this.logger.verbose(`parseInput: cursor=${requestTextForLog(cursor)}`);
    this.state.set('cursor', cursor);
    this.logger.verbose('parseInput:done');
  }

  /**
   * Ensure remote app capabilities are loaded before listing resource templates.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');

    // Get all apps from all app registries (same approach as ResourceRegistry.initialize)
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

  @Stage('findTemplates')
  async findTemplates() {
    this.logger.verbose('findTemplates:start');

    try {
      const templates: Array<{ ownerName: string; template: ResourceEntry }> = [];

      // Get resource templates from scope's resource registry
      // `availableWhen.surface`: leave out templates not offered to the surface this listing is for.
      const callSurface = callSurfaceOf((this.rawInput as { ctx?: unknown } | undefined)?.ctx);
      const scopeTemplates = this.scope.resources
        .getResourceTemplates()
        .filter((template) => isOfferedOnSurface(template.metadata.availableWhen, callSurface));
      this.logger.verbose(`findTemplates: scope templates=${scopeTemplates.length}`);

      for (const template of scopeTemplates) {
        // A template whose URI template another app registered first is never matched, so it is not listed either
        if (template.uriTemplate && this.scope.resources.findByUriTemplate(template.uriTemplate) !== template) continue;
        templates.push({ ownerName: template.owner.id, template });
      }

      const { resources: personResources } = await personEntriesOf(this.scope, callerOfInput(this.rawInput));
      for (const template of personResources.filter(({ isTemplate }) => isTemplate)) {
        if (template.uriTemplate && this.scope.resources.findByUriTemplate(template.uriTemplate)) continue;
        templates.push({ ownerName: template.owner.id, template });
      }

      this.logger.verbose(`findTemplates: total templates collected=${templates.length}`);
      if (templates.length === 0) {
        // Not a warning: most servers have no templates, and each listing (an agent's list_resources included) asks
        this.logger.verbose('findTemplates: no resource templates found');
      }

      this.state.set('templates', templates);
      this.logger.verbose('findTemplates:done');
    } catch (error) {
      this.logger.error('findTemplates: failed to collect templates', error);
      throw error;
    }
  }

  /** Leave out the resource templates whose `enabled` (their own, or the server's for them) is off for this request. */
  @Stage('filterByEnabled')
  async filterByEnabled() {
    const { templates } = this.state.required;
    this.state.set(
      'templates',
      await enabledItems(
        templates,
        ({ template }) => switchesOf(this.scope, 'resources', template),
        this.tryGetContext(),
        this.logger,
      ),
    );
  }

  /**
   * Filter resource templates by entry-level authorities.
   * Hookable: developers can use Will/Did/Around on 'filterByAuthorities'.
   */
  @Stage('filterByAuthorities')
  async filterByAuthorities() {
    this.logger.verbose('filterByAuthorities:start');
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;

    const templates = this.state.required.templates;
    const ctx = (this.rawInput as Record<string, unknown>)['ctx'] as Record<string, unknown> | undefined;
    const authInfo = (ctx?.['authInfo'] ?? {}) as Record<string, unknown>;

    const filtered = await Promise.all(
      templates.map(async (item) => {
        const metadata = item.template.metadata as unknown as Record<string, unknown>;
        const authorities = metadata['authorities'];
        if (!authorities) return item;
        // An entry published after the startup check can declare authorities no engine checks
        if (!engine || !ctxBuilder) return null;

        const listed = await isListedByAuthorities(
          engine,
          ctxBuilder,
          authorities as import('@frontmcp/auth').AuthoritiesMetadata,
          authInfo,
          item.template.fullName || item.template.name,
          this.logger,
        );
        return listed ? item : null;
      }),
    );

    this.state.set(
      'templates',
      filtered.filter((item): item is (typeof templates)[number] => item !== null),
    );
    this.logger.verbose('filterByAuthorities:done');
  }

  /** An anonymous caller sees only the templates `publicAccess` lists, as `resources/read` reads them. */
  @Stage('filterByPublicAccess')
  async filterByPublicAccess() {
    const ctx = (this.rawInput as { ctx?: { authInfo?: unknown; agentPrivateCall?: boolean } } | undefined)?.ctx;
    const isListed = await publicResourceFilter(this.scope, ctx);
    if (!isListed) return;
    this.state.set(
      'templates',
      this.state.required.templates.filter(({ template }) => isListed(template)),
    );
  }

  @Stage('resolveConflicts')
  async resolveConflicts() {
    this.logger.verbose('resolveConflicts:start');

    try {
      const found = this.state.required.templates;

      const counts = new Map<string, number>();
      for (const { template } of found) {
        const baseName = template.metadata.name;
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

      const resolved = found.map(({ ownerName, template }) => {
        const baseName = template.metadata.name;
        const finalName = conflicts.has(baseName) ? namespacedName(ownerName, baseName) : baseName;
        return { ownerName, template, finalName };
      });

      this.state.set('resolvedTemplates', resolved);
      this.logger.verbose('resolveConflicts:done');
    } catch (error) {
      this.logger.error('resolveConflicts: failed to resolve conflicts', error);
      throw error;
    }
  }

  @Stage('parseTemplates')
  async parseTemplates() {
    this.logger.verbose('parseTemplates:start');

    try {
      const resolved = this.state.required.resolvedTemplates;

      // A `clients` profile can drop numeric annotations, as it does for resources
      const annotationsMode = callerClientProfile(this.scope.metadata.clients, {
        context: this.tryGetContext(),
        authInfo: (this.input.ctx as { authInfo?: ClientNameSources['authInfo'] } | undefined)?.authInfo,
        notifications: this.scope.notifications,
      })?.annotations;

      const resourceTemplates: ResponseTemplateItem[] = resolved
        .filter(({ template }) => template.uriTemplate != null)
        .map(({ finalName, template }) => {
          // Extract uriTemplate with type narrowing (guaranteed by filter above)
          const uriTemplate = template.uriTemplate as string;

          const item: ResponseTemplateItem = {
            uriTemplate,
            name: finalName,
            title: template.metadata.title,
            description: template.metadata.description,
            mimeType: template.metadata.mimeType,
            icons: template.metadata.icons,
          };

          const annotations = annotationsForClient(template.metadata.annotations, annotationsMode, false);
          if (annotations) item.annotations = annotations;

          const metaFromMetadata = template.metadata._meta;
          if (metaFromMetadata && Object.keys(metaFromMetadata).length > 0) item._meta = { ...metaFromMetadata };

          // Add _meta for MCP Apps widget templates (ui/* namespace per spec), keeping the template's own ui keys
          if (template.metadata.mimeType === 'text/html;profile=mcp-app') {
            const rawUi = item._meta?.['ui'];
            const existingUi: Record<string, unknown> =
              rawUi !== null && typeof rawUi === 'object' && !Array.isArray(rawUi)
                ? (rawUi as Record<string, unknown>)
                : {};
            item._meta = { ...(item._meta ?? {}), ui: { ...existingUi, resourceUri: uriTemplate } };
          }

          return item;
        });

      const preview = this.sample(resourceTemplates.map((t) => t.name)).join(', ');
      const extra = resourceTemplates.length > 5 ? `, +${resourceTemplates.length - 5} more` : '';
      this.logger.verbose(
        `parseTemplates: prepared ${resourceTemplates.length} template descriptor(s): ${preview}${extra}`,
      );

      const surface = surfaceHash(resourceTemplates.map(({ uriTemplate }) => uriTemplate));
      this.respond({ resourceTemplates, _meta: { [SURFACE_META_KEY]: surface } });
      this.logger.verbose('parseTemplates: response sent');
      this.logger.verbose('parseTemplates:done');
    } catch (error) {
      if (error instanceof FlowControl) throw error;
      this.logger.error('parseTemplates: failed to parse templates', error);
      throw error;
    }
  }
}
