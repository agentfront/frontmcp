import { type Token, type Type } from '@frontmcp/di';
import { type z } from '@frontmcp/lazy-zod';
import { brandClass, isBrandedInstance } from '@frontmcp/utils';

import type { FrontMcpContext, RequestMetadata } from '../../context/frontmcp-context';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { shortenZodMessage } from '../../errors/validation-issues';
import type { ClientInfo } from '../../notification';
import { type HookEntry, type ScopeEntry } from '../entries';
import { type FlowMetadata, type FlowName } from '../metadata';
import { type TransportProtocolType } from '../types';
import { type ProviderRegistryInterface } from './internal';
import { FlowState, type FlowStateOf } from './internal/flow.utils';
import { type FrontMcpLogger } from './logger.interface';

export type FlowInputOf<N extends FlowName> = z.infer<ExtendFlows[N]['input']>;
export type FlowOutputOf<N extends FlowName> = z.infer<ExtendFlows[N]['output']>;
export type FlowPlanOf<N extends FlowName> = ExtendFlows[N]['plan'];
export type FlowCtxOf<N extends FlowName> = ExtendFlows[N]['ctx'];
export type FlowStagesOf<N extends FlowName> = ExtendFlows[N]['stage'];
export type FlowExecuteStagesOf<N extends FlowName> = ExtendFlows[N]['executeStage'];

export type FlowControlType = 'respond' | 'fail' | 'abort' | 'next' | 'handled';

/** The request a flow run serves, as a hook reads it (`ctx.request`); a field is undefined when the run has no such value. */
export interface FlowRequestInfo {
  /** The session the server verified for the request. */
  readonly sessionId: string | undefined;
  /** The client's name and version, sent with the request or at its session's initialize. */
  readonly clientInfo: ClientInfo | undefined;
  /** The request's user agent, content type, accept header, client IP and `x-frontmcp-*` headers. */
  readonly metadata: RequestMetadata | undefined;
  /** The transport the request's session was opened over, when its session records it (an anonymous one does not). */
  readonly protocol: TransportProtocolType | undefined;
}

/** The lists `ctx.notify.listChanged()` can tell every connected client changed. */
export type ListChangedKind = 'tools' | 'resources' | 'prompts';

/** Notifications a flow run sends to the connected clients (`ctx.notify`). */
export interface FlowNotifier {
  /** Sends `notifications/<kind>/list_changed` to every connected session. */
  listChanged(kind: ListChangedKind): void;
}

// A flow subclass that already assigns one of these names keeps its own value.
function shadowWithOwnValue(target: object, key: 'request' | 'notify' | 'error', value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: true });
}

function setStackTraceLimit(limit: number): void {
  try {
    Error.stackTraceLimit = limit;
  } catch {
    // Frozen intrinsics: the stack is captured as before.
  }
}

export class FlowControl extends Error {
  /**
   * `instanceof FlowControl` also recognises the signal of another copy of the SDK in the process, such
   * as the CommonJS copy `@frontmcp/observability` loads in an ES-module project (#802).
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  /**
   * @param message The signal's `message`: a fail carries the message of the error passed to `this.fail()`, so a
   *   `catch` around a call that failed (`this.callTool()`, an `Around` hook's `next()`) reads why.
   */
  constructor(
    public readonly type: FlowControlType,
    public readonly output: any,
    message?: string,
  ) {
    // A respond, next or handled signal is not an error: capturing a stack for each one costs every request.
    const stackTraceLimit = Error.stackTraceLimit;
    const skipStack = typeof stackTraceLimit === 'number' && type !== 'fail' && type !== 'abort';
    if (skipStack) setStackTraceLimit(0);
    super(message);
    if (skipStack) setStackTraceLimit(stackTraceLimit);
  }

  static respond<T>(output: T): never {
    throw new FlowControl('respond', output);
  }

  static next(): never {
    throw new FlowControl('next', null);
  }

  static handled(): never {
    throw new FlowControl('handled', null);
  }

  static fail(error: Error): never {
    shortenZodMessage(error);
    // Preserve the original error object on the FlowControl envelope so
    // downstream formatters can extract `PublicMcpError.getPublicMessage()`
    // (or walk the cause/originalError chain). Keeping `output.error` as the
    // message string maintains backwards compatibility with existing
    // callers that read it directly. The signal's own message is the error's too.
    const fc = new FlowControl('fail', { error: error.message }, error.message);
    (fc as { originalError?: Error }).originalError = error;
    throw fc;
  }

  static abort(reason: string): never {
    throw new FlowControl('abort', reason);
  }
}

brandClass(FlowControl, '@frontmcp/sdk:FlowControl');

/** A state key of a list flow that holds its entries, and how to find the app that owns one of its items. */
export interface ListHookSlice {
  readonly key: string;
  readonly ownerOf: (item: unknown, scope: ScopeEntry) => string | undefined;
}

// 1) The actual abstract class (value)
export abstract class FlowBase<N extends FlowName = FlowName> {
  /**
   * The id of the app that owns the entry a run targets, read from the raw input before hooks load.
   * Entries an app's adapters and plugins provide belong to that app. App-scoped hooks run only when it matches their app.
   */
  static resolveHookOwnerId?: (
    rawInput: unknown,
    scope: ScopeEntry,
  ) => string | undefined | Promise<string | undefined>;

  /**
   * For a list flow: the state keys that hold its entries, and the hook owner id of each item (the id of the app that
   * owns it, or undefined for an entry no app owns). A hook of a plugin installed on an app runs on its own app's
   * items only (and, with `appliesTo: 'uncovered-apps'`, those of apps no instance of it covers); its changes are
   * put back in the items' places, so the list keeps its order. `'all-apps'` and server-level hooks see every item.
   */
  static listHookSlices?: readonly ListHookSlice[];

  /**
   * The class of the entry a run targets (the `@Tool`, `@Resource`, `@Prompt`, `@Agent` or `@Job` class),
   * read from the raw input before the run starts, after `resolveHookOwnerId`. The hooks that class
   * declares as `static` methods for this flow join the run from its first stage: they need no
   * instance, so they can hook the stages that run before the entry's instance is built (#701).
   */
  static resolveHookEntryClass?: (
    rawInput: unknown,
    scope: ScopeEntry,
  ) => Token | undefined | Promise<Token | undefined>;

  /** The run's answer carries the dev hook trace, `_meta['frontmcp/trace']`, when the server has it on. */
  static readonly tracesHooksInAnswer?: boolean;

  /**
   * A run answered with an SSE stream the host drains after the run returns runs its closing (`finalize`) stages
   * once the stream ends, rather than before the stream starts (BC2-013).
   */
  static readonly closesAfterStreamedAnswer?: boolean;

  /**
   * The flow serves the MCP endpoint: an error out of a run is answered as a JSON-RPC error envelope with
   * `data.code` (the error contract), not as `{ error }` JSON or a plain-text 500.
   */
  static readonly answersAsJsonRpc?: boolean;

  /** The flow answers a CORS preflight its host passed on (`http:request`); no other flow takes one. */
  static readonly answersCorsPreflight?: boolean;

  protected input: FlowInputOf<N>;
  state: FlowStateOf<N> = FlowState.create({});
  scopeLogger: FrontMcpLogger;

  constructor(
    protected readonly metadata: FlowMetadata<N>,
    readonly rawInput: Partial<FlowInputOf<N>> | any,
    protected readonly scope: ScopeEntry,
    protected readonly appendContextHooks: (hooks: Array<Pick<HookEntry, 'metadata'>>) => void,
    protected readonly deps: ReadonlyMap<Token, unknown> = new Map(),
    private readonly retargetEntryHooks?: (ownerId: string | undefined, entryClass: Token | undefined) => Promise<void>,
    private readonly entryOwnerId?: () => string | undefined,
  ) {
    this.input = (metadata.inputSchema as any)?.parse?.(rawInput);
    this.scopeLogger = scope.logger;
  }

  /**
   * Runs once the run's finalize stages ended, however they ended: also when a stage or hook failed before the
   * `finalize` stage ran. Where a flow lets go of what it holds for the run; what it throws is logged and dropped.
   */
  async afterFinalizeStages(): Promise<void> {
    return undefined;
  }

  /**
   * A provider for a hook or stage: one of the run's own (its request's context providers included), else one of
   * the server's, else one of the app that owns the entry the run serves (its tool, resource, prompt or job).
   */
  get<T>(token: Token<T>): T {
    if (this.deps.has(token)) return this.deps.get(token) as T;
    try {
      return this.scope.providers.get(token);
    } catch (error) {
      // The server's own providers win, so a token both register resolves as it always has
      const appProviders = this.entryAppProviders();
      if (!appProviders) throw error;
      return appProviders.get(token);
    }
  }

  /** The providers of the app that owns the run's entry, when it has one. */
  private entryAppProviders(): ProviderRegistryInterface | undefined {
    const ownerId = this.entryOwnerId?.();
    if (ownerId === undefined) return undefined;
    return this.scope.apps.getApps().find((app) => app.id === ownerId)?.providers;
  }

  /** The request this run serves; its fields are undefined when the run has no request context. */
  get request(): FlowRequestInfo {
    const context = this.tryGetContext();
    const sessionId = context?.verifiedSessionId;
    let clientInfo = context?.clientInfo;
    if (!clientInfo && sessionId) clientInfo = this.scope.notifications.getClientInfo(sessionId, context?.authInfo);
    return {
      sessionId,
      clientInfo,
      metadata: context?.metadata,
      protocol: context?.sessionMetadata?.protocol,
    };
  }

  set request(value: FlowRequestInfo) {
    shadowWithOwnValue(this, 'request', value);
  }

  /** Notifications the run sends to the connected clients. */
  get notify(): FlowNotifier {
    return {
      listChanged: (kind) => this.scope.notifications.broadcastNotification(`notifications/${kind}/list_changed`),
    };
  }

  set notify(value: FlowNotifier) {
    shadowWithOwnValue(this, 'notify', value);
  }

  /** The first failure of the run (`state.flowError`), for the stages and `Finally` hooks after it. */
  get error(): Error | undefined {
    const flowError: unknown = this.state.get('flowError' as never);
    return flowError instanceof Error ? flowError : undefined;
  }

  set error(value: Error | undefined) {
    shadowWithOwnValue(this, 'error', value);
  }

  /** Hand the stages still to come to the app and `static` hooks of the entry a hook switched to, in place of the first's. */
  protected async useEntryHooks(ownerId: string | undefined, entryClass: Token | undefined): Promise<void> {
    await this.retargetEntryHooks?.(ownerId, entryClass);
  }

  /** End the run with `output`, parsed by the flow's `outputSchema` when it declares one and sent as it is otherwise. */
  respond(output: FlowOutputOf<N>) {
    const outputSchema = this.metadata.outputSchema as z.ZodObject<any> | undefined;
    throw FlowControl.respond(outputSchema ? outputSchema.parse(output) : output);
  }

  fail(error: Error) {
    throw FlowControl.fail(error);
  }

  protected abort(message: string) {
    throw FlowControl.abort(message);
  }

  protected next() {
    throw FlowControl.next();
  }

  protected handled() {
    throw FlowControl.handled();
  }

  /**
   * Get the current FrontMcpContext from AsyncLocalStorage.
   * Available in all stages after context initialization.
   *
   * @throws Error if not in a context scope
   */
  protected get context(): FrontMcpContext {
    const storage = this.scope.providers.get(FrontMcpContextStorage);
    return storage.getStoreOrThrow();
  }

  /**
   * Safely try to get FrontMcpContext (returns undefined if not available).
   * Use this when context might not be available (e.g., non-HTTP flows).
   */
  protected tryGetContext(): FrontMcpContext | undefined {
    try {
      const storage = this.scope.providers.get(FrontMcpContextStorage);
      return storage.getStore();
    } catch {
      return undefined;
    }
  }
}

export type FlowType<Provide = FlowBase<any>> = Type<Provide>;
