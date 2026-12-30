import { tokenName, type Token, type Type } from '@frontmcp/di';
import { randomUUID } from '@frontmcp/utils';

import {
  ScopeEntry,
  type FlowInputOf,
  type FlowName,
  type FlowOutputOf,
  type FlowRecord,
  type FlowType,
  type ServerRequest,
} from '../common';
import { FrontMcpContextStorage } from '../context';
import { leaveRequest } from '../context/frontmcp-context-storage';
import { inProcessRequestContext, startsOwnRequest, type InProcessRequestMetadata } from '../context/metadata.utils';
import { FlowNameConflictError, FlowNotRegisteredError, RegistryDependencyNotRegisteredError } from '../errors';
import type ProviderRegistry from '../provider/provider.registry';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { sessionIdOfRun } from '../task/task-owner';
import { FlowInstance } from './flow.instance';
import { normalizeFlow } from './flow.utils';

export default class FlowRegistry extends RegistryAbstract<FlowInstance<FlowName>, FlowRecord, FlowType[]> {
  /** The names another class took, so each replacement is reported once. */
  private readonly reportedReplacedNames = new Set<string>();

  constructor(providers: ProviderRegistry, list: FlowType[]) {
    super('FlowRegistry', providers, list);
  }

  protected override buildMap(list: FlowType[]): RegistryBuildMapResult<FlowRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, FlowRecord>();
    const graph = new Map<Token, Set<Token>>();

    for (const raw of list) {
      const rec = normalizeFlow(raw);
      const provide = rec.provide;
      tokens.add(provide);
      defs.set(provide, rec);
      graph.set(provide, new Set());
    }

    return { tokens, defs, graph };
  }

  protected buildGraph() {
    for (const token of this.tokens) {
      const rec = this.defs.get(token)!;
      const deps = rec.metadata.dependsOn ?? [];

      for (const d of deps) {
        if (d == ScopeEntry) {
          this.graph.get(token)!.add(ScopeEntry);
        } else {
          if (!this.providers.get(d)) {
            throw new RegistryDependencyNotRegisteredError('Flow', tokenName(token), tokenName(d));
          }
          this.graph.get(token)!.add(d);
        }
      }
    }
  }

  /** Instantiate adapters, run fetch/transform, and populate registries. */
  protected async initialize(): Promise<void> {
    const readyArr: Promise<void>[] = [];
    for (const token of this.tokens) {
      const instance = this.initializeOne(token);
      readyArr.push(instance.ready);
    }
    await Promise.all(readyArr);
  }

  private initializeOne(token: Token) {
    const rec = this.defs.get(token)!;
    const deps = this.graph.get(token)!;

    const instance = new FlowInstance(this.providers.getActiveScope(), rec, deps, this.providers);
    this.instances.set(rec.metadata.name, instance);
    return instance;
  }

  /**
   * A class registered under the name of a flow another class runs replaces that flow, a built-in one included.
   * Under `future.uniqueFlowNames` (the 2.0 behavior) it is refused; otherwise it still replaces it, and a
   * warning names the flow once.
   */
  private checkNameTaken(rec: FlowRecord): void {
    const name = rec.metadata.name;
    const registered = this.instances.get(name)?.record.provide;
    if (registered === undefined || registered === rec.provide) return;
    const scope = this.providers.getActiveScope();
    if (scope.metadata.future?.uniqueFlowNames === true) {
      throw new FlowNameConflictError(name, tokenName(registered), tokenName(rec.provide));
    }
    if (this.reportedReplacedNames.has(name)) return;
    this.reportedReplacedNames.add(name);
    scope.logger.warn(
      `Flow "${name}" registered by ${tokenName(rec.provide)} replaces the one ${tokenName(registered)} registered. ` +
        'Set future: { uniqueFlowNames: true } in @FrontMcp to refuse a flow name that is taken; 2.0 refuses it by default.',
    );
  }

  async registryFlows(rawFlows: FlowType[]): Promise<void> {
    const readyArr: Promise<void>[] = [];
    for (const raw of rawFlows) {
      const rec = normalizeFlow(raw);
      const provide = rec.provide;
      this.checkNameTaken(rec);
      this.tokens.add(provide);
      this.defs.set(provide, rec);
      this.graph.set(provide, new Set());
      readyArr.push(this.initializeOne(provide).ready);
    }
    await Promise.all(readyArr);
  }

  runFlow<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name> | undefined> {
    const flow = this.instances.get(name);
    if (!flow) {
      throw new FlowNotRegisteredError(name);
    }

    // Get context storage for MCP flows (if not already in a context)
    const contextStorage = this.getContextStorage();
    if (!contextStorage) {
      // No context storage available, run without context (backward compatibility)
      return flow.run(input, deps ?? new Map()) as Promise<FlowOutputOf<Name> | undefined>;
    }

    // Check if we're already in a request's context (e.g., HTTP middleware flow)
    const existingContext = contextStorage.getStore();
    const isInRequest = existingContext !== undefined && !existingContext.bindingsOnly;
    if (isInRequest && !startsOwnRequest((input as { ctx?: unknown } | undefined)?.ctx)) {
      // Already in context, run directly
      return flow.run(input, deps ?? new Map()) as Promise<FlowOutputOf<Name> | undefined>;
    }

    return leaveRequest(() => this.runInOwnContext(flow, input, deps, contextStorage));
  }

  /** Runs `flow` in a new request context, made from what `input` says of its request. */
  private runInOwnContext<Name extends FlowName>(
    flow: FlowInstance<FlowName>,
    input: FlowInputOf<Name>,
    deps: Map<Token, Type> | undefined,
    contextStorage: FrontMcpContextStorage,
  ): Promise<FlowOutputOf<Name> | undefined> {
    const scope = this.providers.getActiveScope();

    // HTTP flows run by adapters without a middleware server (the Web fetch handler)
    // enter through the same request context the Express middleware builds.
    const httpRequest = (input as { request?: ServerRequest } | undefined)?.request;
    if (httpRequest?.headers && !(input as { ctx?: unknown }).ctx) {
      return Promise.resolve(
        contextStorage.runForHttpRequest(httpRequest, scope.id, async () => {
          return flow.run(input, deps ?? new Map()) as Promise<FlowOutputOf<Name> | undefined>;
        }),
      );
    }

    // Extract session info from MCP handler context (input.ctx.authInfo)
    // MCP handlers pass { request, ctx } where ctx has authInfo
    const mcpCtx = (input as any)?.ctx;
    const authInfo = mcpCtx?.authInfo;

    // Direct calls carry their headers as `ctx.metadata` (#709) and their platform bindings as `ctx.platformEnv` (#706)
    const inProcessMetadata: InProcessRequestMetadata | undefined = mcpCtx?.metadata;
    // Any other flow takes those of the shared work that runs it, the only context that can still be held here
    const inProcessPlatformEnv: unknown = startsOwnRequest(mcpCtx)
      ? mcpCtx.platformEnv
      : contextStorage.getStore()?.platformEnv;

    // Get session ID from authInfo (set by ensureAuthInfo in transport adapter)
    // Fall back to anonymous session if not available
    const rawSessionId = sessionIdOfRun(authInfo?.sessionId);
    const sessionId =
      typeof rawSessionId === 'string' && rawSessionId.trim().length > 0 ? rawSessionId.trim() : `anon:${randomUUID()}`;

    // Wrap flow execution in FrontMcpContext
    return Promise.resolve(
      contextStorage.run(
        {
          sessionId,
          scopeId: scope.id,
          authInfo,
          ...(inProcessMetadata
            ? inProcessRequestContext(inProcessMetadata, { forwardsHeader: contextStorage.forwardsHeader })
            : {}),
          // Per request, in the context only: `this.workerEnv` reads it; process.env is never written
          ...(inProcessPlatformEnv !== undefined ? { platformEnv: inProcessPlatformEnv } : {}),
        },
        async () => {
          return flow.run(input, deps ?? new Map()) as Promise<FlowOutputOf<Name> | undefined>;
        },
      ),
    );
  }

  /**
   * Find the name of the first registered flow whose HTTP matcher claims this
   * request (method + `middleware.path` prefix + `canActivate`). For runtimes
   * with no middleware server (the web-fetch/Worker handler), this replaces
   * Express's route dispatch so auth/well-known/oauth flows still run. Returns
   * `undefined` when no flow matches.
   */
  async findHttpFlowName(
    request: ServerRequest,
    exclude: ReadonlySet<string> = new Set(),
  ): Promise<FlowName | undefined> {
    for (const instance of this.instances.values()) {
      const name = instance.name;
      if (exclude.has(name)) continue;
      if (await instance.matchHttp(request)) return name as FlowName;
    }
    return undefined;
  }

  /**
   * Get FrontMcpContextStorage from providers (with fallback).
   * Returns undefined if not available (backward compatibility).
   */
  private getContextStorage(): FrontMcpContextStorage | undefined {
    try {
      return this.providers.get(FrontMcpContextStorage);
    } catch {
      return undefined;
    }
  }
}
