import { type Token } from '@frontmcp/di';
import { type ZodType } from '@frontmcp/lazy-zod';

import {
  type EntryOwnerRef,
  type ProviderEntry,
  type ProviderRegistryInterface,
  type ProviderViews,
  type RegistryKind,
  type RegistryType,
  type ScopeEntry,
  type ToolInputType,
  type ToolOutputType,
} from '../common';
import { type ToolInputOf, type ToolOutputOf } from '../common/decorators';
import { JobEntry } from '../common/entries/job.entry';
import { JobContext, type JobCtorArgs } from '../common/interfaces/job.interface';
import { JobKind, type JobFunctionTokenRecord, type JobRecord } from '../common/records/job.record';
import { DynamicJobDirectExecutionError, InvalidRegistryKindError, ProviderNotAvailableError } from '../errors';
import { InvalidHookFlowError, InvalidOutputError } from '../errors/mcp.error';
import { describeUnreachableEntryClassHooks, unreachableHooksMessage } from '../hooks/entry-class-hooks';
import type HookRegistry from '../hooks/hook.registry';
import { normalizeHooksFromCls } from '../hooks/hooks.utils';
import type ProviderRegistry from '../provider/provider.registry';
import { outputCheckOf, resolveEntrySchema } from '../schema/entry-schema';
import { parseGiven } from '../schema/parse-given';
import { warnOfSlowPatterns } from '../schema/slow-patterns';
import { jobClassHooksJoin } from './flows/execute-job.flow';

/**
 * Concrete implementation of a job that can be executed.
 */
export class JobInstance<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends JobEntry<InSchema, OutSchema, In, Out> {
  private readonly _providers: ProviderRegistry;
  readonly scope: ScopeEntry;
  readonly hooks: HookRegistry;

  constructor(record: JobRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this._providers = providers;
    this.name = record.metadata.id || record.metadata.name;
    this.fullName = this.owner.id + ':' + this.name;
    this.scope = this._providers.getActiveScope();
    this.hooks = this.scope.hooks;

    // A Zod raw shape, a Standard Schema or a JSON Schema object
    this.inputSchema = (record.metadata.inputSchema ?? {}) as InSchema;

    // outputSchema
    this.outputSchema = (record.metadata.outputSchema ?? {}) as OutSchema;

    this.ready = this.initialize();
  }

  protected async initialize() {
    // A schema with no JSON Schema to list stops startup here
    this.getInputJsonSchema();
    this.getOutputJsonSchema();
    const { inputSchema, outputSchema } = this;
    warnOfSlowPatterns(`Job "${this.name}"`, { inputSchema, outputSchema }, this.scope);

    if (this.record.kind === JobKind.DYNAMIC) {
      return; // Dynamic jobs don't have hooks from classes
    }

    // A job class's hooks run on its attempts' `jobs:execute-job` flow (#700); hooks for any other flow
    // would never run on it, so they fail startup, as they do on a tool class.
    const allHooks = normalizeHooksFromCls(this.record.provide);
    if (allHooks.length === 0) return;
    const className = (this.record.provide as { name?: string } | undefined)?.name ?? this.name;

    const invalidHooks = allHooks.filter((hook) => hook.metadata.flow !== jobClassHooksJoin.flow);
    if (invalidHooks.length > 0) {
      const declared = invalidHooks.map((h) => `${h.metadata.method}() on ${h.metadata.flow}`).join(', ');
      throw new InvalidHookFlowError(
        `Job "${className}" has hooks for unsupported flows: ${declared}. Only the job flow ` +
          `(${jobClassHooksJoin.flow}) is supported on job classes; hook other flows from a provider or a plugin.`,
      );
    }

    // Instance methods run on the instance 'createJobContext' builds; static ones from the first stage (#701).
    const unreachable = describeUnreachableEntryClassHooks(allHooks, jobClassHooksJoin, []);
    if (unreachable.length > 0) {
      throw new InvalidHookFlowError(unreachableHooksMessage('Job', className, unreachable));
    }

    await this.hooks.registerHooks(this.record.provide, ...allHooks);
  }

  getMetadata() {
    return this.record.metadata;
  }

  get providers(): ProviderRegistry {
    return this._providers;
  }

  override create(
    input: In,
    extra: {
      authInfo: Partial<Record<string, unknown>>;
      contextProviders?: unknown;
      attempt?: number;
      signal?: AbortSignal;
      onProgress?: JobCtorArgs<In>['onProgress'];
      runId?: string;
      progressTarget?: JobCtorArgs<In>['progressTarget'];
      onLog?: JobCtorArgs<In>['onLog'];
    },
  ): JobContext<InSchema, OutSchema, In, Out> {
    const metadata = this.metadata;
    const providers = extra.contextProviders
      ? new RequestOverAppProviders(extra.contextProviders as ProviderRegistryInterface, this._providers)
      : this._providers;
    const scope = this._providers.getActiveScope();
    const logger = scope.logger;
    const authInfo = extra.authInfo;

    const jobCtorArgs: JobCtorArgs<In> = {
      metadata,
      input,
      providers,
      logger,
      authInfo,
      attempt: extra.attempt ?? 1,
      signal: extra.signal,
      onProgress: extra.onProgress,
      ...(extra.runId !== undefined && { runId: extra.runId }),
      ...(extra.progressTarget && { progressTarget: extra.progressTarget }),
      ...(extra.onLog && { onLog: extra.onLog }),
    };

    switch (this.record.kind) {
      case JobKind.CLASS_TOKEN:
        return new this.record.provide(jobCtorArgs) as JobContext<InSchema, OutSchema, In, Out>;
      case JobKind.FUNCTION:
        return new FunctionJobContext<InSchema, OutSchema, In, Out>(this.record as JobFunctionTokenRecord, jobCtorArgs);
      case JobKind.DYNAMIC:
        throw new DynamicJobDirectExecutionError(this.name);
      default:
        throw new InvalidRegistryKindError('job', (this.record as { kind: string }).kind);
    }
  }

  override async parseInput(input: unknown): Promise<In> {
    // Zod parses as declared; any other schema validates through its own `~standard.validate`, which may be async
    const resolved = resolveEntrySchema(this.inputSchema);
    return (await parseGiven(resolved.zod, resolved.vendor === 'zod' ? input : (input ?? {}))) as In;
  }

  /** The result as the job's `outputSchema` accepts it; an empty raw shape checks nothing. */
  override parseOutput(raw: Out | Partial<Out>): unknown {
    const schema = outputCheckOf(this.outputSchema);
    return schema ? checkedOutput(schema.safeParse(raw)) : raw;
  }

  override async parseOutputAsync(raw: Out | Partial<Out>): Promise<unknown> {
    const schema = outputCheckOf(this.outputSchema);
    return schema ? checkedOutput(await schema.safeParseAsync(raw)) : raw;
  }

  override safeParseOutput(
    raw: Out | Partial<Out>,
  ): { success: true; data: unknown } | { success: false; error: Error } {
    try {
      return { success: true, data: this.parseOutput(raw) };
    } catch (error: any) {
      return { success: false, error };
    }
  }
}

/** Request providers first, then the job's app registry for what the request providers don't know. */
class RequestOverAppProviders implements ProviderRegistryInterface {
  constructor(
    private readonly requestProviders: ProviderRegistryInterface,
    private readonly appProviders: ProviderRegistryInterface,
  ) {}

  get<T>(token: Token<T>): T {
    try {
      return this.requestProviders.get(token);
    } catch (error) {
      if (error instanceof ProviderNotAvailableError) return this.appProviders.get(token);
      throw error;
    }
  }

  getScope(): ScopeEntry {
    return this.requestProviders.getScope();
  }

  getProviders(): ProviderEntry[] {
    return this.requestProviders.getProviders();
  }

  getRegistries<T extends RegistryKind>(type: T): RegistryType[T][] {
    return this.requestProviders.getRegistries(type);
  }

  buildViews(
    sessionKey: string,
    contextProviders?: Map<Token, unknown>,
    contextSource?: ProviderRegistryInterface,
  ): Promise<ProviderViews> {
    return this.requestProviders.buildViews(sessionKey, contextProviders, contextSource);
  }
}

class FunctionJobContext<
  InSchema extends ToolInputType,
  OutSchema extends ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends JobContext<InSchema, OutSchema, In, Out> {
  constructor(
    private readonly record: JobFunctionTokenRecord,
    args: JobCtorArgs<In>,
  ) {
    super(args);
  }

  execute(input: In): Promise<Out> {
    return this.record.provide(input, this);
  }
}

/** The parsed output, or `InvalidOutputError` at the first issue. */
function checkedOutput(parsed: ReturnType<ZodType['safeParse']>): unknown {
  if (parsed.success) return parsed.data;
  const firstIssue = parsed.error.issues[0];
  throw new InvalidOutputError({
    reason: 'output does not match outputSchema',
    path: firstIssue?.path.length ? firstIssue.path.join('.') : undefined,
  });
}
