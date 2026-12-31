import 'reflect-metadata';

import { type GetPromptRequest, type GetPromptResult } from '@frontmcp/protocol';

import { parsePackageSpecifier } from '../../esm-loader/package-specifier';
import type { EntrySchema, InferEntrySchema } from '../../schema/entry-schema.types';
import { type PromptContext } from '../interfaces';
import { frontMcpPromptMetadataSchema, type EsmOptions, type PromptMetadata, type RemoteOptions } from '../metadata';
// ═══════════════════════════════════════════════════════════════════
// STATIC METHODS: Prompt.esm() and Prompt.remote()
// ═══════════════════════════════════════════════════════════════════

import { PromptKind, type PromptEsmTargetRecord, type PromptRemoteRecord } from '../records/prompt.record';
import { extendedPromptMetadata, FrontMcpPromptTokens } from '../tokens';
import { PARSE_ONCE } from '../utils/parse-once';
import { validateRemoteUrl } from '../utils/validate-remote-url';
import { markHooksShared } from './class-hooks';

/**
 * Decorator that marks a class as a McpPrompt module and provides metadata
 */
function FrontMcpPrompt(providedMetadata: PromptMetadata): ClassDecorator {
  return (target: Function) => {
    const metadata = frontMcpPromptMetadataSchema.parse(providedMetadata, PARSE_ONCE);

    Reflect.defineMetadata(FrontMcpPromptTokens.type, true, target);
    markHooksShared(target);

    const extended: Record<string, unknown> = {};
    for (const property in metadata) {
      if (FrontMcpPromptTokens[property]) {
        Reflect.defineMetadata(FrontMcpPromptTokens[property], metadata[property], target);
      } else {
        extended[property] = metadata[property];
      }
    }
    Reflect.defineMetadata(extendedPromptMetadata, extended, target);
  };
}

/** The arguments `execute()` gets: the value `argsSchema` gives (#1841), else the arguments as sent. */
export type PromptArgsOf<Metadata> = Metadata extends { argsSchema: infer Schema }
  ? undefined extends Schema
    ? GetPromptRequest['params']['arguments']
    : InferEntrySchema<Schema>
  : GetPromptRequest['params']['arguments'];

export type FrontMcpPromptExecuteHandler<Args = GetPromptRequest['params']['arguments']> = (
  args: Args,
  ...tokens: unknown[]
) => GetPromptResult | Promise<GetPromptResult>;

/**
 * Function-style prompt builder.
 * Returns a callable with attached metadata for registration.
 */
type FunctionalPromptResult = (() => FrontMcpPromptExecuteHandler) & {
  [key: symbol]: unknown;
};

function frontMcpPrompt<T extends PromptMetadata>(
  providedMetadata: T,
): (handler: FrontMcpPromptExecuteHandler<PromptArgsOf<T>>) => FunctionalPromptResult {
  return (execute) => {
    const metadata = frontMcpPromptMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    const toolFunction = function () {
      return execute;
    } as FunctionalPromptResult;
    Object.assign(toolFunction, {
      [FrontMcpPromptTokens.type]: 'function-prompt',
      [FrontMcpPromptTokens.metadata]: metadata,
    });
    return toolFunction;
  };
}

function promptEsm(specifier: string, targetName: string, options?: EsmOptions<PromptMetadata>): PromptEsmTargetRecord {
  const parsed = parsePackageSpecifier(specifier);
  return {
    kind: PromptKind.ESM,
    provide: Symbol(`esm-prompt:${parsed.fullName}:${targetName}`),
    specifier: parsed,
    targetName,
    options,
    metadata: {
      name: targetName,
      description: `Prompt "${targetName}" from ${parsed.fullName}`,
      arguments: [],
      ...options?.metadata,
    },
  };
}

function promptRemote(url: string, targetName: string, options?: RemoteOptions<PromptMetadata>): PromptRemoteRecord {
  validateRemoteUrl(url);
  return {
    kind: PromptKind.REMOTE,
    provide: Symbol(`remote-prompt:${url}:${targetName}`),
    url,
    targetName,
    transportOptions: options?.transportOptions,
    remoteAuth: options?.remoteAuth,
    client: options?.client,
    options,
    metadata: {
      name: targetName,
      description: `Remote prompt "${targetName}" from ${url}`,
      arguments: [],
      ...options?.metadata,
    },
  };
}

Object.assign(FrontMcpPrompt, {
  esm: promptEsm,
  remote: promptRemote,
});

// ============================================================================
// Type Checking Helpers
// ============================================================================

// ---------- ctor & reflection ----------
// `any` is intentional in __Ctor and __R: using `unknown[]` breaks constructor
// inference and instance type extraction needed for decorator type checking.
type __Ctor = (new (...a: any[]) => any) | (abstract new (...a: any[]) => any);
type __R<C extends __Ctor> = C extends new (...a: any[]) => infer R
  ? R
  : C extends abstract new (...a: any[]) => infer R
    ? R
    : never;

// ---------- friendly branded errors ----------
type __MustExtendPromptCtx<C extends __Ctor> =
  __R<C> extends PromptContext ? unknown : { 'Prompt class error': 'Class must extend PromptContext' };

type __ExecParams<C extends __Ctor> = __R<C> extends { execute: (...args: infer P) => unknown } ? P : never;
type __IsAny<T> = 0 extends 1 & T ? true : false;

// execute()'s parameter must be exactly what argsSchema gives, or left out
type __MustArgs<C extends __Ctor, Args> =
  __IsAny<Args> extends true
    ? unknown
    : [__ExecParams<C>] extends [readonly []]
      ? unknown
      : __ExecParams<C> extends readonly [infer Param, ...unknown[]]
        ? [Param] extends [Args]
          ? [Args] extends [Param]
            ? unknown
            : { 'execute() parameter error': 'Parameter type is too wide for argsSchema.'; expected_args_type: Args }
          : { 'execute() parameter error': 'Parameter type does not match argsSchema.'; expected_args_type: Args }
        : unknown;

type PromptDecorator = {
  <S extends EntrySchema>(
    metadata: Omit<PromptMetadata, 'argsSchema'> & { argsSchema: S },
  ): <C extends __Ctor>(cls: C & __MustExtendPromptCtx<C> & __MustArgs<C, InferEntrySchema<S>>) => C;
  (metadata: PromptMetadata): <C extends __Ctor>(cls: C & __MustExtendPromptCtx<C>) => C;
  esm: typeof promptEsm;
  remote: typeof promptRemote;
};

const Prompt = FrontMcpPrompt as unknown as PromptDecorator;

export { FrontMcpPrompt, Prompt, frontMcpPrompt, frontMcpPrompt as prompt };
