/**
 * The name the built-in sign-in, provider and consent pages, a `login.render` page (`ctx.clientName`), the
 * `authenticate()` context and the `@AuthUi` state show for an OAuth client (#1505).
 *
 * A client's name is its CIMD document's `client_name`, else the `client_name` it registered (DCR, or `clientName` in
 * `dcr.clients`), else its `client_id`. The authorize flow resolves it once, from the CIMD document and registration it
 * validated, and keeps it on the pending authorization: the pages after it (the one shown again after a failed
 * sign-in, the consent screens) use that name, even when the registration is no longer in memory.
 *
 * Every name except a pre-registered one is self-asserted: a DCR `client_name` comes from an unauthenticated
 * `POST /oauth/register`. It is shown as text only: the built-in pages escape it, and `login.render` must too. For
 * display it is cut to {@link CLIENT_NAME_DISPLAY_MAX} characters, with line breaks, control characters and invisible
 * formatting characters (bidirectional overrides, zero-width spaces) removed, so it can neither reorder nor hide the
 * text around it. Letters that draw nothing (Hangul fillers, the blank Braille pattern) count as spaces, and a name
 * with no letter, digit, punctuation or symbol left is no name. The registration itself keeps what the client sent.
 *
 * Since a name proves nothing, the pages also show where the client's code goes and whether the operator listed the
 * client ({@link clientDetailsOf}).
 */
import { isCimdClientId, type ClientDetails } from '@frontmcp/auth';
import { isOrchestratedMode } from '@frontmcp/auth/schemas';

import type { ScopeEntry } from '../common';
import type { LocalPrimaryAuth } from './instances/instance.local-primary-auth';

/** The longest client name the pages show, in characters. A longer one ends with `…`. */
export const CLIENT_NAME_DISPLAY_MAX = 64;

/** What the pages show for a client whose name and `client_id` have nothing visible left. */
export const UNNAMED_CLIENT = 'Unnamed client';

/** Control characters and line or paragraph separators: shown as a space. */
const BREAKING_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/**
 * Format characters (bidirectional overrides and isolates, zero-width spaces, the byte order mark…): removed. The
 * zero-width joiner and non-joiner stay, as emoji and some scripts need them.
 */
const INVISIBLE_CHARACTERS = /(?![\u200C\u200D])\p{Cf}/gu;

/** Letters and symbols that draw nothing: the Hangul fillers and the blank Braille pattern. Shown as a space. */
const BLANK_CHARACTERS = /[\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** A character a person can read: a letter, digit, punctuation mark or symbol. */
const READABLE_CHARACTER = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** `name` as the pages show it; empty when nothing readable is left. */
function forDisplay(name: string): string {
  const visible = name
    .replace(BREAKING_CHARACTERS, ' ')
    .replace(BLANK_CHARACTERS, ' ')
    .replace(INVISIBLE_CHARACTERS, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!READABLE_CHARACTER.test(visible)) return '';
  const characters = Array.from(visible);
  if (characters.length <= CLIENT_NAME_DISPLAY_MAX) return visible;
  return `${characters
    .slice(0, CLIENT_NAME_DISPLAY_MAX - 1)
    .join('')
    .trimEnd()}…`;
}

/**
 * The first of `names` with something to show, as the pages show it, else `clientId` as they show it, else
 * {@link UNNAMED_CLIENT}: an unregistered client's id is whatever the request sent, and is never shown unformatted.
 *
 * @param clientId - the client's `client_id`, the last fallback
 * @param names - candidate names, most trusted first (CIMD `client_name`, then the registered `client_name`)
 */
export function clientDisplayName(clientId: string, ...names: Array<string | undefined>): string {
  for (const name of names) {
    const shown = typeof name === 'string' ? forDisplay(name) : '';
    if (shown) return shown;
  }
  return forDisplay(clientId) || UNNAMED_CLIENT;
}

/**
 * The display name of the client of a pending authorization or federated session.
 *
 * The name kept on the record wins. A record written before it was kept falls back to the client's CIMD document,
 * then its registration (read from the token storage when this process doesn't hold it), then its `client_id`. A
 * lookup that fails falls through to the next one.
 */
export async function resolveClientDisplayName(
  scope: ScopeEntry,
  client: { clientId: string; clientName?: string },
): Promise<string> {
  const { clientId } = client;
  if (client.clientName) return clientDisplayName(clientId, client.clientName);

  const auth = scope.auth as
    | (Partial<Pick<LocalPrimaryAuth, 'dcrClientRegistry'>> & {
        cimdService?: {
          enabled?: boolean;
          isCimdClientId?: (id: string) => boolean;
          resolveClientMetadata?: (id: string) => Promise<{ metadata?: { client_name?: string } }>;
        };
      })
    | undefined;

  const cimd = auth?.cimdService;
  if (cimd?.enabled && cimd.isCimdClientId?.(clientId)) {
    try {
      const resolution = await cimd.resolveClientMetadata?.(clientId);
      return clientDisplayName(clientId, resolution?.metadata?.client_name);
    } catch {
      return clientDisplayName(clientId);
    }
  }

  const registry = auth?.dcrClientRegistry;
  try {
    const registered = registry?.load ? await registry.load(clientId) : registry?.get?.(clientId);
    return clientDisplayName(clientId, registered?.client_name);
  } catch {
    return clientDisplayName(clientId);
  }
}

/** Whether the operator listed the client: in `dcr.clients`, or a metadata document URL in `cimd.trustedClientIds`. */
export function isListedClient(scope: ScopeEntry, clientId: string): boolean {
  const auth = scope.auth as Partial<Pick<LocalPrimaryAuth, 'dcrClientRegistry'>> | undefined;
  if (auth?.dcrClientRegistry?.get(clientId)?.preRegistered) return true;
  const options = scope.auth?.options;
  const cimd = options && isOrchestratedMode(options) ? options.cimd : undefined;
  if (cimd?.enabled === false || !cimd?.trustedClientIds?.includes(clientId)) return false;
  return isCimdClientId(clientId, cimd.security?.allowInsecureForTesting);
}

/** What the pages show about a client beside its name: where its code goes, its id, and whether it is listed. */
export function clientDetailsOf(scope: ScopeEntry, client: { clientId: string; redirectUri: string }): ClientDetails {
  return { clientId: client.clientId, redirectUri: client.redirectUri, listed: isListedClient(scope, client.clientId) };
}
