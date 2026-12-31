import 'reflect-metadata';

import { type ReadResourceRequest, type ReadResourceResult } from '@frontmcp/protocol';

import { parsePackageSpecifier } from '../../esm-loader/package-specifier';
import {
  registerWorkerResourceClass,
  registerWorkerResourceHandler,
  type WorkerResourceClass,
} from '../../offload/worker-resources';
import type { EntrySchema, InferEntrySchema } from '../../schema/entry-schema.types';
import { type ResourceContext } from '../interfaces';
// ═══════════════════════════════════════════════════════════════════
// STATIC METHODS: Resource.esm() and Resource.remote()
// ═══════════════════════════════════════════════════════════════════
import {
  frontMcpResourceMetadataSchema,
  frontMcpResourceTemplateMetadataSchema,
  type EsmOptions,
  type RemoteOptions,
  type ResourceMetadata,
  type ResourceTemplateMetadata,
} from '../metadata';
import { ResourceKind, type ResourceEsmTargetRecord, type ResourceRemoteRecord } from '../records/resource.record';
import {
  extendedResourceMetadata,
  extendedResourceTemplateMetadata,
  FrontMcpResourceTemplateTokens,
  FrontMcpResourceTokens,
} from '../tokens';
import { captureCallerFile } from '../utils/caller-dir.utils';
import { PARSE_ONCE } from '../utils/parse-once';
import { validateRemoteUrl } from '../utils/validate-remote-url';
import { markHooksShared } from './class-hooks';

/** Basenames of THIS decorator file, skipped so the captured frame is the module that declares the resource. */
const RESOURCE_DECORATOR_BASENAMES = [
  'resource.decorator.ts',
  'resource.decorator.js',
  'resource.decorator.mjs',
  'resource.decorator.cjs',
];

/** The module a `worker: true` resource is declared in, which its worker imports to read it. */
function workerModuleOf(metadata: { worker?: unknown }): string | undefined {
  return metadata.worker ? captureCallerFile(RESOURCE_DECORATOR_BASENAMES) : undefined;
}

/**
 * Decorator that marks a class as a McpResource module and provides metadata
 */
function FrontMcpResource(providedMetadata: ResourceMetadata): ClassDecorator {
  const workerModule = workerModuleOf(providedMetadata);
  return (target: Function) => {
    const metadata = frontMcpResourceMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    if (metadata.worker) registerWorkerResourceClass(target as WorkerResourceClass, metadata, workerModule);

    Reflect.defineMetadata(FrontMcpResourceTokens.type, true, target);
    markHooksShared(target);

    const extended: Record<string, unknown> = {};
    for (const property in metadata) {
      if (FrontMcpResourceTokens[property]) {
        Reflect.defineMetadata(FrontMcpResourceTokens[property], metadata[property], target);
      } else {
        extended[property] = metadata[property];
      }
    }
    Reflect.defineMetadata(extendedResourceMetadata, extended, target);
  };
}

/**
 * Decorator that marks a class as a McpResourceTemplate module and provides metadata
 */
function FrontMcpResourceTemplate(providedMetadata: ResourceTemplateMetadata): ClassDecorator {
  const workerModule = workerModuleOf(providedMetadata);
  return (target: Function) => {
    const metadata = frontMcpResourceTemplateMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    if (metadata.worker) registerWorkerResourceClass(target as WorkerResourceClass, metadata, workerModule);

    Reflect.defineMetadata(FrontMcpResourceTemplateTokens.type, true, target);
    markHooksShared(target);

    const extended: Record<string, unknown> = Object.create(null);
    for (const property in metadata) {
      if (Object.prototype.hasOwnProperty.call(FrontMcpResourceTemplateTokens, property)) {
        Reflect.defineMetadata(FrontMcpResourceTemplateTokens[property], metadata[property], target);
      } else {
        extended[property] = metadata[property];
      }
    }
    Reflect.defineMetadata(extendedResourceTemplateMetadata, extended, target);
  };
}

export type FrontMcpResourceExecuteHandler = (
  uri: ReadResourceRequest['params']['uri'],
  ...tokens: any[]
) => ReadResourceResult | Promise<ReadResourceResult>;

/** The parameters `execute()` gets: the value `paramsSchema` gives (#1841), else the strings taken from the URI. */
export type ResourceTemplateParamsOf<Metadata> = Metadata extends { paramsSchema: infer Schema }
  ? undefined extends Schema
    ? Record<string, string>
    : InferEntrySchema<Schema>
  : Record<string, string>;

export type FrontMcpResourceTemplateExecuteHandler<Params = Record<string, string>> = (
  uri: ReadResourceRequest['params']['uri'],
  params: Params,
  ...tokens: any[]
) => ReadResourceResult | Promise<ReadResourceResult>;

/**
 * Function builder that creates a function-style static resource.
 * Use for simple resources that don't need class-based context.
 *
 * @example
 * ```ts
 * const AppConfig = resource({
 *   name: 'app-config',
 *   uri: 'config://app',
 *   mimeType: 'application/json',
 * })((uri) => ({
 *   contents: [{ uri, text: JSON.stringify({ version: '1.0.0' }) }]
 * }));
 * ```
 */
function frontMcpResource<T extends ResourceMetadata>(
  providedMetadata: T,
): (handler: FrontMcpResourceExecuteHandler) => () => FrontMcpResourceExecuteHandler {
  const workerModule = workerModuleOf(providedMetadata);
  return (execute) => {
    const metadata = frontMcpResourceMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    if (metadata.worker) registerWorkerResourceHandler(execute, metadata, workerModule);
    const resourceFunction = function () {
      return execute;
    };
    Object.assign(resourceFunction, {
      [FrontMcpResourceTokens.type]: 'function-resource',
      [FrontMcpResourceTokens.metadata]: metadata,
    });
    return resourceFunction;
  };
}

/**
 * Function builder that creates a function-style resource template.
 * Use for simple templated resources that don't need class-based context.
 *
 * @example
 * ```ts
 * const UserProfile = resourceTemplate({
 *   name: 'user-profile',
 *   uriTemplate: 'users://{userId}/profile',
 *   mimeType: 'application/json',
 * })((uri, params) => ({
 *   contents: [{ uri, text: JSON.stringify({ id: params.userId }) }]
 * }));
 * ```
 */
function frontMcpResourceTemplate<T extends ResourceTemplateMetadata>(
  providedMetadata: T,
): (
  handler: FrontMcpResourceTemplateExecuteHandler<ResourceTemplateParamsOf<T>>,
) => () => FrontMcpResourceTemplateExecuteHandler<ResourceTemplateParamsOf<T>> {
  const workerModule = workerModuleOf(providedMetadata);
  return (execute) => {
    const metadata = frontMcpResourceTemplateMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    // A worker gets the parameters as paramsSchema gave them, as the handler does
    if (metadata.worker)
      registerWorkerResourceHandler(execute as FrontMcpResourceTemplateExecuteHandler, metadata, workerModule);
    const resourceFunction = function () {
      return execute;
    };
    Object.assign(resourceFunction, {
      [FrontMcpResourceTemplateTokens.type]: 'function-resource-template',
      [FrontMcpResourceTemplateTokens.metadata]: metadata,
    });
    return resourceFunction;
  };
}

function resourceEsm(
  specifier: string,
  targetName: string,
  options?: EsmOptions<ResourceMetadata>,
): ResourceEsmTargetRecord {
  const parsed = parsePackageSpecifier(specifier);
  return {
    kind: ResourceKind.ESM,
    provide: Symbol(`esm-resource:${parsed.fullName}:${targetName}`),
    specifier: parsed,
    targetName,
    options,
    metadata: {
      name: targetName,
      description: `Resource "${targetName}" from ${parsed.fullName}`,
      uri: `esm://${targetName}`,
      ...options?.metadata,
    },
  };
}

function resourceRemote(
  url: string,
  targetName: string,
  options?: RemoteOptions<ResourceMetadata>,
): ResourceRemoteRecord {
  validateRemoteUrl(url);
  return {
    kind: ResourceKind.REMOTE,
    provide: Symbol(`remote-resource:${url}:${targetName}`),
    url,
    targetName,
    transportOptions: options?.transportOptions,
    remoteAuth: options?.remoteAuth,
    client: options?.client,
    options,
    metadata: {
      name: targetName,
      description: `Remote resource "${targetName}" from ${url}`,
      uri: `remote://${targetName}`,
      ...options?.metadata,
    },
  };
}

Object.assign(FrontMcpResource, {
  esm: resourceEsm,
  remote: resourceRemote,
});

// ============================================================================
// Type Checking Helpers
// ============================================================================

// ---------- ctor & reflection ----------
type __Ctor = (new (...a: any[]) => any) | (abstract new (...a: any[]) => any);
type __R<C extends __Ctor> = C extends new (...a: any[]) => infer R
  ? R
  : C extends abstract new (...a: any[]) => infer R
    ? R
    : never;

// ---------- friendly branded errors ----------
type __MustExtendResourceCtx<C extends __Ctor> =
  __R<C> extends ResourceContext<any, any> ? unknown : { 'Resource class error': 'Class must extend ResourceContext' };

type ResourceDecorator = {
  (metadata: ResourceMetadata): <C extends __Ctor>(cls: C & __MustExtendResourceCtx<C>) => C;
  esm: typeof resourceEsm;
  remote: typeof resourceRemote;
};

type __ExecParams<C extends __Ctor> = __R<C> extends { execute: (...args: infer P) => unknown } ? P : never;
type __IsAny<T> = 0 extends 1 & T ? true : false;

// execute()'s second parameter must be exactly what paramsSchema gives, or left out
type __MustParams<C extends __Ctor, Params> =
  __IsAny<Params> extends true
    ? unknown
    : __ExecParams<C> extends readonly [unknown, infer Param, ...unknown[]]
      ? [Param] extends [Params]
        ? [Params] extends [Param]
          ? unknown
          : { 'execute() parameter error': 'params type is too wide for paramsSchema.'; expected_params_type: Params }
        : { 'execute() parameter error': 'params type does not match paramsSchema.'; expected_params_type: Params }
      : unknown;

type ResourceTemplateDecorator = {
  <S extends EntrySchema>(
    metadata: Omit<ResourceTemplateMetadata, 'paramsSchema'> & { paramsSchema: S },
  ): <C extends __Ctor>(cls: C & __MustExtendResourceCtx<C> & __MustParams<C, InferEntrySchema<S>>) => C;
  (metadata: ResourceTemplateMetadata): <C extends __Ctor>(cls: C & __MustExtendResourceCtx<C>) => C;
};

const Resource = FrontMcpResource as unknown as ResourceDecorator;
const _ResourceTemplate = FrontMcpResourceTemplate as unknown as ResourceTemplateDecorator;

export {
  FrontMcpResource,
  Resource,
  FrontMcpResourceTemplate,
  _ResourceTemplate as ResourceTemplate,
  frontMcpResource,
  frontMcpResource as resource,
  frontMcpResourceTemplate,
  frontMcpResourceTemplate as resourceTemplate,
};
