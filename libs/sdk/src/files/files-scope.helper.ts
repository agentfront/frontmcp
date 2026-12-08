/** Sets up the MCP files extension of a scope: its settings, storage, used-`requestState` marks and HTTP routes. */
import { createStorage } from '@frontmcp/utils';

import {
  normalizeEntryPrefix,
  normalizeScopeBase,
  type FrontMcpLogger,
  type HttpMethod,
  type HttpRouteConfig,
} from '../common';
import type { FilesOptions } from '../common/metadata/files.metadata';
import { ScopeConfigurationError } from '../errors';
import { idempotencyStorageConfig } from '../tool/idempotency/idempotency-store';
import { fileArgumentProblemsOf } from './file-arguments';
import type { FileRouteRequest } from './file-storage.types';
import { claimStoreOf, FileTransfers } from './file-transfers';

const KEY_PREFIX = 'mcp:files:';
const FORM_OVERHEAD_BYTES = 64 * 1024;

export interface FileTransfersSetup {
  options: boolean | FilesOptions;
  runtime: 'browser' | 'server';
  redis?: unknown;
  sqlite?: { path?: string };
  logger: FrontMcpLogger;
  /** Registers the routes of `path` targets; undefined where the scope serves no HTTP. */
  registerRoutes?: (routes: HttpRouteConfig[], bodyLimit: number) => void;
  entryPath: string;
  routeBase: string;
}

/** The files extension of a scope, with the routes of its `path` targets registered under the MCP address. */
export async function setUpFileTransfers(setup: FileTransfersSetup): Promise<FileTransfers> {
  const storage = await createStorage(
    idempotencyStorageConfig({
      redis: setup.redis,
      sqlite: setup.sqlite?.path ? (setup.sqlite as { path: string }) : undefined,
      idempotency: { store: { keyPrefix: KEY_PREFIX } },
    }),
  );
  const transfers = FileTransfers.create(setup.options, setup.runtime, claimStoreOf(storage));
  const served = transfers.storage;
  const serve = served.serve?.bind(served);
  if (served.targets === 'path' && serve && setup.registerRoutes) {
    const mcpBase = `${normalizeEntryPrefix(setup.entryPath)}${normalizeScopeBase(setup.routeBase)}`;
    const route = (method: HttpMethod, kind: FileRouteRequest['kind']): HttpRouteConfig => ({
      method,
      path: `${mcpBase}/files/${kind === 'upload' ? 'u' : 'd'}/:token`,
      fetch: (request, { params }) => serve(request, { kind, token: params['token'] ?? '' }),
    });
    setup.registerRoutes(
      [route('PUT', 'upload'), route('POST', 'upload'), route('GET', 'download'), route('HEAD', 'download')],
      transfers.settings.maxFileBytes + FORM_OVERHEAD_BYTES,
    );
    transfers.pathTargetsServed = true;
  } else if (served.targets === 'path' && setup.runtime !== 'browser' && typeof setup.options === 'object') {
    if (setup.options.upload || setup.options.download) {
      setup.logger.warn('[files] this server serves no HTTP, so the file storage has no targets: files go inline only');
    }
  }
  return transfers;
}

/** Refuses a tool whose input schema marks its root as a file, and warns about roots that hide its files. */
export function checkFileArguments(
  tools: ReadonlyArray<{ name: string; getInputJsonSchema(): Record<string, unknown> | null }>,
  logger: Pick<FrontMcpLogger, 'warn'>,
): void {
  for (const tool of tools) {
    const { error, warnings } = fileArgumentProblemsOf(tool.getInputJsonSchema());
    if (error) throw new ScopeConfigurationError(`Tool "${tool.name}": ${error}`);
    for (const warning of warnings) logger.warn(`[files] tool "${tool.name}": ${warning}`);
  }
}
