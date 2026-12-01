import { getEnv } from '@frontmcp/utils';

import {
  getRequestBaseUrl,
  normalizeEntryPrefix,
  normalizeScopeBase,
  type ScopeEntry,
  type ServerRequest,
} from '../common';
import { DEFAULT_REGISTRY_PUBLIC_KEY_ENV, toRegistryAuthRecord } from '../common/types/options/registry';

export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';

const MAX_TITLE_LENGTH = 100;

export const isHttpsUrl = (url: string): boolean => url.startsWith('https://');

const envVarsReportedInvalid = new Set<string>();

/** Read per request: a Worker's env reaches `process.env` only with its first request. */
export function resolveRegistryAuthRecord(scope: Pick<ScopeEntry, 'metadata' | 'logger'>): string | undefined {
  const registry = scope.metadata.registry;
  if (!registry) return undefined;
  if (registry.publicKey) return toRegistryAuthRecord(registry.publicKey);

  const envName = registry.publicKeyEnv ?? DEFAULT_REGISTRY_PUBLIC_KEY_ENV;
  const configuredKey = getEnv(envName)?.trim();
  if (!configuredKey) return undefined;

  const record = toRegistryAuthRecord(configuredKey);
  if (!record && !envVarsReportedInvalid.has(envName)) {
    envVarsReportedInvalid.add(envName);
    scope.logger.warn(
      `MCP Registry domain proof not served: ${envName} is neither a base64 Ed25519 public key nor a "v=MCPv1; k=...; p=..." record`,
    );
  }
  return record;
}

export function mcpEndpointPath(scope: Pick<ScopeEntry, 'entryPath' | 'routeBase'>): string {
  return `${normalizeEntryPrefix(scope.entryPath)}${normalizeScopeBase(scope.routeBase)}`;
}

export function serverCardPath(scope: Pick<ScopeEntry, 'entryPath' | 'routeBase'>): string {
  return `${mcpEndpointPath(scope)}/server-card`;
}

/** The server card's fields that `info` and the request give: the ones the landing page shows too. */
export function serverCardFields(
  scope: Pick<ScopeEntry, 'metadata' | 'entryPath' | 'routeBase'>,
  request: ServerRequest,
): { title?: string; websiteUrl?: string; endpointUrl: string } {
  const { title, websiteUrl } = scope.metadata.info;
  return {
    ...(title && title.length <= MAX_TITLE_LENGTH ? { title } : {}),
    ...(websiteUrl && isHttpsUrl(websiteUrl) ? { websiteUrl } : {}),
    endpointUrl: getRequestBaseUrl(request, mcpEndpointPath(scope) || '/'),
  };
}
