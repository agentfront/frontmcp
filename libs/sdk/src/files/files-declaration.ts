import { FILES_EXTENSION_ID, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

/** What a request declared of the files extension. */
export interface DeclaredFiles {
  upload: boolean;
  download: boolean;
}

function isSettings(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The files settings a handler's `ctx` declared: read per request, on protocol 2026-07-28 and later only (an older
 * request declares nothing), and none when they name a `revision` this server does not know.
 */
function declaredSettingsOf(ctx: unknown): Record<string, unknown> | undefined {
  const { protocolVersion, mrtrExchange } = (ctx ?? {}) as {
    protocolVersion?: unknown;
    mrtrExchange?: { clientCapabilities?: unknown };
  };
  if (typeof protocolVersion !== 'string' || protocolVersion < PROTOCOL_2026_07_28) return undefined;
  const capabilities = mrtrExchange?.clientCapabilities;
  const extensions = isSettings(capabilities) ? capabilities['extensions'] : undefined;
  const settings = isSettings(extensions) ? extensions[FILES_EXTENSION_ID] : undefined;
  return isSettings(settings) && !('revision' in settings) ? settings : undefined;
}

/** What a handler's `ctx` declared of the files extension. */
export function declaredFilesOf(ctx: unknown): DeclaredFiles {
  const settings = declaredSettingsOf(ctx);
  return { upload: isSettings(settings?.['upload']), download: isSettings(settings?.['download']) };
}

/** Whether a handler's `ctx` declared the files extension at all, even with empty settings (inline only). */
export function declaresFilesExtension(ctx: unknown): boolean {
  return declaredSettingsOf(ctx) !== undefined;
}
