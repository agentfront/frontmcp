// file: libs/sdk/src/prompt/flows/prompts-list.flow.ts

import { namespacedName } from '@frontmcp/utils';

import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  type FlowPlan,
  type FlowRunOptions,
  type PromptEntry,
} from '../../common';

import 'reflect-metadata';

import { internalZ as z } from '@frontmcp/lazy-zod';
import { ListPromptsRequestSchema, ListPromptsResultSchema, type Prompt } from '@frontmcp/protocol';

import { callerOfInput, personEntriesOf } from '../../app/person-entries.utils';
import { publicAccessFor, publicAccessMatcher } from '../../auth/public-access.utils';
import { callSurfaceOf, isOfferedOnSurface } from '../../common/availability';
import { InvalidInputError, InvalidMethodError } from '../../errors';
import { listHookSlicesOf } from '../../hooks/own-app-slices';
import { requestTextForLog } from '../../logger/request-text';
import { enabledItems, SURFACE_META_KEY, surfaceHash, switchesOf } from '../../surface';
import { isListedByAuthorities } from '../../surface/entry-authorized';
import { appOwnerIdOf } from '../../utils/lineage.utils';
import { lookupPrompt } from '../prompt-lookup.utils';

const inputSchema = z.object({
  request: ListPromptsRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = ListPromptsResultSchema;

const stateSchema = z.object({
  cursor: z.string().optional(),
  prompts: z.array(
    z.object({
      ownerName: z.string(),
      // z.any() used because PromptEntry is a complex abstract class type
      prompt: z.any(),
    }),
  ),
  /** Every prompt `findPrompts` collected, before any filter: names that collide here stay qualified. */
  foundPrompts: z
    .array(
      z.object({
        ownerName: z.string(),
        // z.any() used because PromptEntry is a complex abstract class type
        prompt: z.any(),
      }),
    )
    .optional(),
  resolvedPrompts: z.array(
    z.object({
      ownerName: z.string(),
      // z.any() used because PromptEntry is a complex abstract class type
      prompt: z.any(),
      finalName: z.string(),
    }),
  ),
});

type ResponsePromptItem = Prompt;

const plan = {
  pre: ['parseInput', 'ensureRemoteCapabilities'],
  execute: ['findPrompts', 'filterByEnabled', 'filterByAuthorities', 'filterByPublicAccess', 'resolveConflicts'],
  post: ['parsePrompts'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'prompts:list-prompts': FlowRunOptions<
      PromptsListFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'prompts:list-prompts' as const;
const { Stage } = FlowHooksOf('prompts:list-prompts');

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class PromptsListFlow extends FlowBase<typeof name> {
  /** Each app's list hooks run on that app's prompts only (BC2-042). */
  static override readonly listHookSlices = listHookSlicesOf(['prompts', 'resolvedPrompts'], (item, scope) => {
    const entry = (item as { prompt?: PromptEntry }).prompt;
    return entry ? appOwnerIdOf(scope.prompts.lineageOf(entry as never) ?? [], entry.owner) : undefined;
  });

  logger = this.scopeLogger.child('PromptsListFlow');

  private sample<T>(arr: T[], n = 5): T[] {
    return arr.slice(0, n);
  }

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    let params: { cursor?: string } | undefined;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params as { cursor?: string } | undefined;
    } catch (e) {
      throw new InvalidInputError('Invalid request format', e instanceof z.ZodError ? e.issues : undefined);
    }

    if (method !== 'prompts/list') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'prompts/list');
    }

    const cursor = params?.cursor;
    if (cursor) this.logger.verbose(`parseInput: cursor=${requestTextForLog(cursor)}`);
    this.state.set('cursor', cursor);
    this.logger.verbose('parseInput:done');
  }

  /**
   * Ensure remote app capabilities are loaded before listing prompts.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');

    // Get all apps from all app registries (same approach as PromptRegistry.initialize)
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

  @Stage('findPrompts')
  async findPrompts() {
    this.logger.verbose('findPrompts:start');

    try {
      const prompts: Array<{ ownerName: string; prompt: PromptEntry }> = [];
      const seenPromptIds = new Set<string>();

      // Get prompts from scope's prompt registry
      // `availableWhen.surface`: leave out prompts not offered to the surface this listing is for.
      const callSurface = callSurfaceOf((this.rawInput as { ctx?: unknown } | undefined)?.ctx);
      const scopePrompts = this.scope.prompts
        .getPrompts()
        .filter((prompt) => isOfferedOnSurface(prompt.metadata.availableWhen, callSurface));
      this.logger.verbose(`findPrompts: scope prompts=${scopePrompts.length}`);

      for (const prompt of scopePrompts) {
        // Deduplicate prompts by owner + name combination
        // This prevents the same prompt from being registered twice while allowing
        // different owners to have prompts with the same name (for conflict resolution)
        const promptId = `${prompt.owner.id}:${prompt.fullName || prompt.metadata.name}`;
        if (!seenPromptIds.has(promptId)) {
          seenPromptIds.add(promptId);
          prompts.push({ ownerName: prompt.owner.id, prompt });
        }
      }

      const { prompts: personPrompts } = await personEntriesOf(this.scope, callerOfInput(this.rawInput));
      for (const prompt of personPrompts) {
        if (!lookupPrompt(this.scope.prompts, prompt.fullName)) prompts.push({ ownerName: prompt.owner.id, prompt });
      }

      this.logger.verbose(
        `findPrompts: total prompts collected=${prompts.length} (deduped from ${scopePrompts.length})`,
      );
      if (prompts.length === 0) {
        this.logger.warn('findPrompts: no prompts found');
      }

      this.state.set('prompts', prompts);
      this.state.set('foundPrompts', prompts);
      this.logger.verbose('findPrompts:done');
    } catch (error) {
      this.logger.error('findPrompts: failed to collect prompts', error);
      throw error;
    }
  }

  /** Leave out the prompts whose `enabled` (their own, or the server's for them) is off for this request. */
  @Stage('filterByEnabled')
  async filterByEnabled() {
    const { prompts } = this.state.required;
    this.state.set(
      'prompts',
      await enabledItems(
        prompts,
        ({ prompt }) => switchesOf(this.scope, 'prompts', prompt),
        this.tryGetContext(),
        this.logger,
      ),
    );
  }

  /**
   * Filter prompts by entry-level authorities, leaving out every prompt with authorities while no engine is
   * configured to check them.
   * Hookable: developers can use Will/Did/Around on 'filterByAuthorities'.
   */
  @Stage('filterByAuthorities')
  async filterByAuthorities() {
    this.logger.verbose('filterByAuthorities:start');
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;

    const prompts = this.state.required.prompts;
    const ctx = (this.rawInput as Record<string, unknown>)['ctx'] as Record<string, unknown> | undefined;
    const authInfo = (ctx?.['authInfo'] ?? {}) as Record<string, unknown>;

    const filtered = await Promise.all(
      prompts.map(async (item) => {
        const prompt = (item as Record<string, unknown>)['prompt'] as Record<string, unknown> | undefined;
        const metadata = prompt?.['metadata'] as Record<string, unknown> | undefined;
        const authorities = metadata?.['authorities'];
        if (!authorities) return item;
        if (!engine || !ctxBuilder) return null;

        const listed = await isListedByAuthorities(
          engine,
          ctxBuilder,
          authorities as import('@frontmcp/auth').AuthoritiesMetadata,
          authInfo,
          String(metadata?.['name']),
          this.logger,
        );
        return listed ? item : null;
      }),
    );

    this.state.set(
      'prompts',
      filtered.filter((item): item is (typeof prompts)[number] => item !== null),
    );
    this.logger.verbose('filterByAuthorities:done');
  }

  /**
   * An anonymous caller sees only the prompts `publicAccess` lists. An agent's model listing the agent's
   * own prompts (`agentPrivateCall`) sees them all: the caller's call to the agent was checked.
   */
  @Stage('filterByPublicAccess')
  async filterByPublicAccess() {
    const ctx = (this.rawInput as Record<string, unknown>)['ctx'] as Record<string, unknown> | undefined;
    const publicAccess = publicAccessFor(this.scope.auth?.options, ctx?.['authInfo']);
    if (!publicAccess || ctx?.['agentPrivateCall'] === true) return;
    const isListed = await publicAccessMatcher(this.scope, publicAccess, 'prompts');
    this.state.set(
      'prompts',
      this.state.required.prompts.filter(({ prompt }) => isListed(prompt)),
    );
  }

  @Stage('resolveConflicts')
  async resolveConflicts() {
    this.logger.verbose('resolveConflicts:start');

    try {
      const found = this.state.required.prompts;

      const counts = new Map<string, number>();
      for (const { prompt } of this.state.foundPrompts ?? found) {
        const baseName = prompt.metadata.name;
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

      const resolved = found.map(({ ownerName, prompt }) => {
        const baseName = prompt.metadata.name;
        const finalName = conflicts.has(baseName) ? namespacedName(ownerName, baseName) : baseName;
        return { ownerName, prompt, finalName };
      });

      this.state.set('resolvedPrompts', resolved);
      this.logger.verbose('resolveConflicts:done');
    } catch (error) {
      this.logger.error('resolveConflicts: failed to resolve conflicts', error);
      throw error;
    }
  }

  @Stage('parsePrompts')
  async parsePrompts() {
    this.logger.verbose('parsePrompts:start');

    try {
      const resolved = this.state.required.resolvedPrompts;

      const prompts: ResponsePromptItem[] = resolved.map(({ finalName, prompt }) => ({
        name: finalName,
        title: prompt.metadata.title,
        description: prompt.metadata.description,
        arguments: prompt.metadata.arguments,
        icons: prompt.metadata.icons,
      }));

      const preview = this.sample(prompts.map((p) => p.name)).join(', ');
      const extra = prompts.length > 5 ? `, +${prompts.length - 5} more` : '';
      this.logger.verbose(`parsePrompts: prepared ${prompts.length} prompt descriptor(s): ${preview}${extra}`);

      this.respond({ prompts, _meta: { [SURFACE_META_KEY]: surfaceHash(prompts.map(({ name }) => name)) } });
      this.logger.verbose('parsePrompts: response sent');
      this.logger.verbose('parsePrompts:done');
    } catch (error) {
      if (error instanceof FlowControl) throw error;
      this.logger.error('parsePrompts: failed to parse prompts', error);
      throw error;
    }
  }
}
