// file: libs/sdk/src/common/interfaces/prompt.interface.ts

import { type FuncType, type Type } from '@frontmcp/di';
import { type AuthInfo, type GetPromptResult } from '@frontmcp/protocol';

import { ToolError } from '../../errors/mcp.error';
import { type PromptMetadata } from '../metadata';
import { type PromptEsmTargetRecord, type PromptRemoteRecord } from '../records/prompt.record';
import { ExecutionContextBase } from './execution-context.interface';
import { FlowControl } from './flow.interface';
import { type ProviderRegistryInterface } from './internal';
import { type FrontMcpLogger } from './logger.interface';

/** A message returned by a prompt; `role` is checked when the prompt runs, so a string literal needs no `as const`. */
export interface PromptMessageInput {
  role: string;
  content: Record<string, unknown>;
}

/** What a prompt's execute() may return; each form is turned into a GetPromptResult. */
export type PromptExecuteResult = string | PromptMessageInput[] | Record<string, unknown> | GetPromptResult;

export interface PromptInterface {
  execute(args: Record<string, any>): Promise<PromptExecuteResult>;
}

/**
 * Functional prompt pattern - returned by prompt() builder.
 * A callable that returns an execute handler, with metadata attached.
 */

export type FunctionalPromptType = (() => any) & { [key: symbol]: unknown };

export type PromptType =
  | Type<PromptInterface>
  | FuncType<PromptInterface>
  | FunctionalPromptType
  | string
  | PromptEsmTargetRecord
  | PromptRemoteRecord;

type HistoryEntry<T> = {
  at: number;
  stage?: string;
  value: T | undefined;
  note?: string;
};

export type PromptCtorArgs = {
  metadata: PromptMetadata;
  args: Record<string, unknown>;
  providers: ProviderRegistryInterface;
  logger: FrontMcpLogger;
  authInfo: AuthInfo;
  signal?: AbortSignal;
};

/**
 * The context of a prompt. `Args` is what `execute()` gets: the arguments as sent, or the value `argsSchema` gives
 * (`@Prompt` checks `execute()` against it, #1841).
 */
export abstract class PromptContext<
  Args extends Record<string, any> = Record<string, any>,
> extends ExecutionContextBase<PromptExecuteResult> {
  protected readonly promptId: string;
  protected readonly promptName: string;
  readonly metadata: PromptMetadata;

  /** The arguments passed to the prompt, as `argsSchema` gives them when it is set */
  readonly args: Args;

  // ---- OUTPUT storages (backing fields)
  private _output?: PromptExecuteResult;

  // ---- histories
  private readonly _outputHistory: HistoryEntry<PromptExecuteResult>[] = [];

  constructor(ctorArgs: PromptCtorArgs) {
    const { metadata, args, providers, logger, authInfo, signal } = ctorArgs;
    // promptId uses the metadata name as the stable identifier for the prompt type
    // (runId is the unique instance identifier for this specific execution)
    super({ providers, logger: logger.child(`prompt:${metadata.name}`), authInfo, signal });
    this.promptName = metadata.name;
    this.promptId = metadata.name;
    this.metadata = metadata;
    this.args = args as Args;
  }

  abstract execute(args: Args): Promise<PromptExecuteResult>;

  /** @deprecated Use `this.auth` or `this.context.authInfo` instead. */
  override get authInfo(): AuthInfo {
    return super.authInfo as AuthInfo;
  }

  public get output(): PromptExecuteResult | undefined {
    return this._output;
  }

  public set output(v: PromptExecuteResult | undefined) {
    this._output = v;
    this._outputHistory.push({ at: Date.now(), stage: this.activeStage, value: v });
  }

  public get outputHistory(): ReadonlyArray<HistoryEntry<PromptExecuteResult>> {
    return this._outputHistory;
  }

  /** The public error `this.fail(message)` fails with: a `ToolError` whose code is `PROMPT_ERROR`. */
  protected override failureFor(message: string): Error {
    return new ToolError(message, { code: 'PROMPT_ERROR' });
  }

  respond(value: GetPromptResult): never {
    // record validated output and surface the value via control flow
    this.output = value;
    FlowControl.respond<GetPromptResult>(value);
  }

  /** Get the error that caused the prompt to fail, if any. */
  public override get error(): Error | undefined {
    return super.error;
  }
}
