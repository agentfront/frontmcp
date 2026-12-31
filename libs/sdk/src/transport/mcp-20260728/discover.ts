/**
 * `server/discover` — protocol 2026-07-28, SEP-2575.
 *
 * Servers MUST implement this RPC. It advertises the versions the server
 * speaks, its capabilities, and its instructions — the payload `initialize`
 * used to return, minus everything that only made sense for a session.
 *
 * Clients MAY skip it entirely and negotiate inline via per-request `_meta`,
 * which is why it must be cheap and side-effect free.
 */
import {
  FILES_EXTENSION_ID,
  type DiscoverResult,
  type EventsExtensionSettings,
  type ServerCapabilities20260728,
} from '@frontmcp/protocol';

import { authExtensionCapabilities } from '../../auth/auth-extensions';
import { type Scope } from '../../scope';
import { buildScopedServerOptions } from '../build-scoped-server-options';
import { ADVERTISED_EXTENSIONS, FRONTMCP_SUPPORTED_PROTOCOL_VERSIONS } from './protocol-20260728.constants';

/** Who asks: a caller over stdio, which has no MCP address, is offered only what works there. */
export interface DiscoverCaller {
  viaStdio?: boolean;
}

/**
 * Project the scope's capability set into the 2026-07-28 shape.
 *
 * The only structural change is `extensions`: this revision promotes optional
 * MCP extensions out of `experimental` into a first-class field, so anything
 * the scope already advertises is merged with the server-level extension list.
 */
export function buildDiscoverCapabilities(scope: Scope, caller: DiscoverCaller = {}): ServerCapabilities20260728 {
  const { capabilities } = buildScopedServerOptions(scope);
  const source = capabilities as Record<string, unknown>;

  const files = scope.files?.extensionSettings({ stdio: caller.viaStdio === true });
  const extensions: Record<string, Record<string, unknown>> = {
    // Without a task store no call ever becomes a task
    ...(scope.taskStore && ADVERTISED_EXTENSIONS),
    ...((source['extensions'] as Record<string, Record<string, unknown>> | undefined) ?? {}),
    ...(files && { [FILES_EXTENSION_ID]: files as Record<string, unknown> }),
    ...authExtensionCapabilities(scope),
  };

  const result: ServerCapabilities20260728 = { extensions };

  if (source['experimental']) result.experimental = source['experimental'] as Record<string, Record<string, unknown>>;
  if (source['logging']) result.logging = source['logging'] as Record<string, unknown>;
  if (source['completions']) result.completions = source['completions'] as Record<string, unknown>;
  if (source['prompts']) result.prompts = source['prompts'] as { listChanged?: boolean };
  if (source['resources']) result.resources = source['resources'] as { subscribe?: boolean; listChanged?: boolean };
  if (source['tools']) result.tools = source['tools'] as { listChanged?: boolean };
  if (source['events']) result.events = source['events'] as EventsExtensionSettings;

  return result;
}

/**
 * Build the `server/discover` result body.
 *
 * `resultType`, `_meta.serverInfo`, `ttlMs` and `cacheScope` are added by the
 * shared result decorator, so this returns only the method-specific fields.
 */
export function buildDiscoverResult(
  scope: Scope,
  instructions?: string,
  caller: DiscoverCaller = {},
): Omit<DiscoverResult, keyof object> {
  const capabilities = buildDiscoverCapabilities(scope, caller);

  return {
    supportedVersions: [...FRONTMCP_SUPPORTED_PROTOCOL_VERSIONS],
    capabilities,
    ...(instructions ? { instructions } : {}),
  } as Omit<DiscoverResult, keyof object>;
}
