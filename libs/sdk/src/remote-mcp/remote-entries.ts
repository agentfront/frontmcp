import { sha256Hex } from '@frontmcp/utils';

import {
  remoteClientOptionsSchema,
  type FrontMcpLogger,
  type PromptRecord,
  type PromptRemoteRecord,
  type RemoteAuthConfig,
  type RemoteClientOptions,
  type RemoteTransportOptions,
  type ResourceRecord,
  type ResourceRemoteRecord,
  type ResourceTemplateRecord,
  type ScopeEntry,
  type ToolRecord,
  type ToolRemoteRecord,
} from '../common';
import { remoteListLimitsSchema } from '../common/metadata/remote-list-limits';
import {
  externalEntrySource,
  pickExternalEntry,
  type ExternalEntryCandidate,
} from '../common/utils/external-entry.utils';
import { ExternalEntryLoadError, type ExternalEntryKind } from '../errors/external-entry.errors';
import { RemoteAuthError } from '../errors/remote.errors';
import {
  buildRemotePromptRecord,
  buildRemoteResourceRecord,
  buildRemoteResourceTemplateRecord,
  buildRemoteToolRecord,
} from './factories/record-builders';
import { McpClientService } from './mcp-client.service';
import type {
  McpClientServiceOptions,
  McpConnectRequest,
  McpRemoteAuthConfig,
  McpRemoteCapabilities,
  McpTransportType,
} from './mcp-client.types';
import type { SignInProofs } from './provider-sign-in-proofs';

interface ScopeWithMcpClient {
  logger: FrontMcpLogger;
  mcpClientService?: McpClientService;
}

/** The scope's MCP client, created by the first remote app or `.remote()` entry that connects; each connection sets its own `refreshInterval`. */
export function mcpClientServiceOf(scope: ScopeWithMcpClient, options?: McpClientServiceOptions): McpClientService {
  if (!scope.mcpClientService) {
    scope.mcpClientService = new McpClientService(scope.logger, options);
  }
  return scope.mcpClientService;
}

/** The request that connects `appId` to the MCP server at `url`. */
export function buildRemoteConnectRequest(target: {
  appId: string;
  name: string;
  url: string;
  transportType?: McpTransportType;
  transportOptions?: RemoteTransportOptions;
  remoteAuth?: RemoteAuthConfig;
  client?: RemoteClientOptions;
  namespace?: string;
  refreshInterval?: number;
  signInProofs?: SignInProofs;
}): McpConnectRequest {
  const { transportOptions } = target;
  return {
    appId: target.appId,
    name: target.name,
    transportType: target.transportType ?? 'http',
    url: target.url,
    transportOptions: {
      timeout: transportOptions?.timeout,
      retryAttempts: transportOptions?.retryAttempts,
      retryDelayMs: transportOptions?.retryDelayMs,
      ...remoteListLimitsSchema.parse(transportOptions ?? {}),
      fallbackToSSE: transportOptions?.fallbackToSSE,
      headers: transportOptions?.headers,
      protocolVersion: transportOptions?.protocolVersion,
    },
    auth: target.remoteAuth as McpRemoteAuthConfig | undefined,
    client: target.client && remoteClientOptionsSchema.parse(target.client),
    namespace: target.namespace,
    refreshInterval: target.refreshInterval,
    signInProofs: target.signInProofs,
  };
}

type RemoteEntrySource = Pick<ToolRemoteRecord, 'url' | 'targetName' | 'transportOptions' | 'remoteAuth' | 'client'>;

interface RemoteEntryServer {
  client: McpClientService;
  appId: string;
  capabilities: McpRemoteCapabilities;
}

const remoteServersByScope = new WeakMap<object, Map<string, Promise<RemoteEntryServer>>>();

const functionIds = new WeakMap<object, number>();
let nextFunctionId = 0;

/** A function's id in this process, so connection options that differ only in a function (an auth mapper) differ. */
function functionIdOf(fn: object): number {
  let id = functionIds.get(fn);
  if (id === undefined) {
    id = nextFunctionId++;
    functionIds.set(fn, id);
  }
  return id;
}

/** One id per URL and connection options, so entries with different credentials or headers never share a connection. */
function remoteEntryAppId(source: RemoteEntrySource): string {
  const { url, transportOptions, remoteAuth, client } = source;
  const connection = { url, transportOptions, remoteAuth, client };
  const serialized = JSON.stringify(connection, (_key, value: unknown) =>
    typeof value === 'function' ? `function#${functionIdOf(value)}` : value,
  );
  return `remote-entry-${sha256Hex(serialized).slice(0, 16)}`;
}

async function connectRemoteEntryServer(
  scope: ScopeEntry,
  source: RemoteEntrySource,
  appId: string,
): Promise<RemoteEntryServer> {
  if (source.remoteAuth?.mode === 'enterprise') {
    throw new RemoteAuthError(
      source.url,
      'remoteAuth enterprise signs in the person who calls, and a .remote() entry is loaded at startup, without one; ' +
        'add the server as a remote app (App.remote())',
    );
  }
  const client = mcpClientServiceOf(scope);
  await client.connect(
    buildRemoteConnectRequest({
      appId,
      name: appId,
      url: source.url,
      transportOptions: source.transportOptions,
      remoteAuth: source.remoteAuth,
      client: source.client,
    }),
  );
  const capabilities = client.getCapabilities(appId) ?? (await client.discoverCapabilities(appId));
  return { client, appId, capabilities };
}

/** Connects to a server once per scope, however many `.remote()` entries name its URL with the same options. */
function connectOnce(scope: ScopeEntry, source: RemoteEntrySource): Promise<RemoteEntryServer> {
  let servers = remoteServersByScope.get(scope);
  if (!servers) {
    servers = new Map();
    remoteServersByScope.set(scope, servers);
  }
  const appId = remoteEntryAppId(source);
  let server = servers.get(appId);
  if (!server) {
    server = connectRemoteEntryServer(scope, source, appId);
    servers.set(appId, server);
  }
  return server;
}

/** The proxy record of the entry a `.remote()` entry names, with its metadata overrides. */
async function loadRemoteEntry<R extends { metadata: object }>(
  scope: ScopeEntry,
  entryKind: ExternalEntryKind,
  record: RemoteEntrySource & { options?: { metadata?: object } },
  candidatesOf: (server: RemoteEntryServer) => ExternalEntryCandidate<R>[],
): Promise<R> {
  const server = await connectOnce(scope, record).catch((error: unknown) => {
    throw new ExternalEntryLoadError(entryKind, record.targetName, externalEntrySource(record), error);
  });
  return pickExternalEntry(entryKind, record, candidatesOf(server), record.options?.metadata);
}

/** The proxy of the tool a `Tool.remote()` entry names. */
export function loadRemoteToolEntry(scope: ScopeEntry, record: ToolRemoteRecord): Promise<ToolRecord> {
  return loadRemoteEntry<ToolRecord>(scope, 'tool', record, ({ client, appId, capabilities }) =>
    capabilities.tools.map((tool) => ({
      name: tool.name,
      toRecord: () => buildRemoteToolRecord(tool, client, appId),
    })),
  );
}

/** The proxy of the resource or resource template a `Resource.remote()` entry names. */
export function loadRemoteResourceEntry(
  scope: ScopeEntry,
  record: ResourceRemoteRecord,
): Promise<ResourceRecord | ResourceTemplateRecord> {
  return loadRemoteEntry<ResourceRecord | ResourceTemplateRecord>(
    scope,
    'resource',
    record,
    ({ client, appId, capabilities }) => [
      ...capabilities.resources.map((resource) => ({
        name: resource.name,
        toRecord: () => buildRemoteResourceRecord(resource, client, appId),
      })),
      ...capabilities.resourceTemplates.map((template) => ({
        name: template.name,
        toRecord: () => buildRemoteResourceTemplateRecord(template, client, appId),
      })),
    ],
  );
}

/** The proxy of the prompt a `Prompt.remote()` entry names. */
export function loadRemotePromptEntry(scope: ScopeEntry, record: PromptRemoteRecord): Promise<PromptRecord> {
  return loadRemoteEntry<PromptRecord>(scope, 'prompt', record, ({ client, appId, capabilities }) =>
    capabilities.prompts.map((prompt) => ({
      name: prompt.name,
      toRecord: () => buildRemotePromptRecord(prompt, client, appId),
    })),
  );
}
