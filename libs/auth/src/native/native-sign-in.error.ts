import { escapeHiddenCharacters } from '@frontmcp/utils';

const MAX_CODE_LENGTH = 100;
const MAX_MESSAGE_LENGTH = 1_000;

/** `text` for a terminal or a log: a control or another character that does not show is escaped, and a long one cut. */
function shown(text: string, maxLength: number): string {
  const visible = escapeHiddenCharacters(text.slice(0, maxLength));
  return text.length > maxLength || visible.length > maxLength ? `${visible.slice(0, maxLength)}…` : visible;
}

/**
 * A native sign-in that failed. `code` is the authorization server's OAuth error code (`access_denied`,
 * `invalid_grant`, ...) when it sent one, else one of this client's: `discovery_failed`, `insecure_url`,
 * `invalid_port`, `port_unavailable`, `browser_launch_failed`, `opened_elsewhere`, `invalid_url`, `issuer_mismatch`, `missing_code`,
 * `timeout`, `invalid_token_response`, `unsafe_token_file`. The message can quote the server: it is at most 1,000
 * characters long, and a character that does not show, such as an escape, is written as `\\u001b`.
 */
export class NativeSignInError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(shown(message, MAX_MESSAGE_LENGTH));
    this.code = shown(code, MAX_CODE_LENGTH);
    this.name = 'NativeSignInError';
  }
}
