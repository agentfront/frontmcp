/**
 * CredentialsAccessorImpl — request-scoped implementation of the
 * `this.credentials` accessor (Checkpoint 3b).
 *
 * Binds a {@link SessionCredentialVault} to the current request's authenticated
 * subject and signing secret. The subject is resolved lazily via the injected
 * `resolveSub` callback (so an anonymous/unauthenticated request yields no
 * credentials), and `requireConnect` mints a framework-signed resume URL using
 * {@link signCredentialResumeToken}.
 */

import { escapeControlCharacters, randomUUID } from '@frontmcp/utils';

import { noopAuthLogger, type AuthLogger } from '../common/auth-logger.interface';
import { type UserStoreOwner } from '../utils/user-store-owner';
import { connectConfirmationCode, type ConnectLinkRef } from './connect-link-guard';
import { buildCredentialResumeUrl, DEFAULT_RESUME_TTL_MS, signCredentialResumeToken } from './credential-resume-link';
import {
  type CredentialNotConnected,
  type CredentialsAccessor,
  type CredentialValue,
  type RequireConnectOptions,
  type RequireConnectResult,
} from './credentials-accessor';
import { type SessionCredentialVault } from './session-credential-vault';

/**
 * Dependencies for {@link CredentialsAccessorImpl}.
 */
export interface CredentialsAccessorDeps {
  /** The per-session credential vault. */
  vault: SessionCredentialVault;
  /**
   * Resolve the current request's authenticated subject (qualified by issuer or tenant when the server keys it so).
   * Returns undefined for anonymous/unauthenticated requests (no credentials are exposed then).
   */
  resolveSub: () => UserStoreOwner | undefined;
  /** Who a connect page names for the current request (`connectAccountOf()`), if anyone. */
  resolveAccount?: () => string | undefined;
  /** Server HMAC signing secret used for resume tokens. */
  signingSecret: string;
  /** The server's `info.name`, which its resume links carry. */
  serverName?: string;
  /** Auth scope base path used to build the resume URL (e.g. `https://host/mcp`). */
  basePath: string;
  /** Resume-token TTL in ms (short-lived). */
  resumeTtlMs?: number;
  /**
   * Set when the connect page asks for a confirmation code: the link to use for a key, `fresh` or the one an earlier
   * round of the same request made, whose code the user has seen.
   */
  confirmedLink?: (key: string, fresh: ConnectLinkRef) => ConnectLinkRef;
  /** Scoped logger. */
  logger?: AuthLogger;
}

export class CredentialsAccessorImpl implements CredentialsAccessor {
  private readonly vault: SessionCredentialVault;
  private readonly resolveSub: () => UserStoreOwner | undefined;
  private readonly resolveAccount?: () => string | undefined;
  private readonly signingSecret: string;
  private readonly serverName?: string;
  private readonly basePath: string;
  private readonly resumeTtlMs?: number;
  private readonly confirmedLink?: CredentialsAccessorDeps['confirmedLink'];
  private readonly logger: AuthLogger;

  constructor(deps: CredentialsAccessorDeps) {
    this.vault = deps.vault;
    this.resolveSub = deps.resolveSub;
    this.resolveAccount = deps.resolveAccount;
    this.signingSecret = deps.signingSecret;
    this.serverName = deps.serverName;
    this.basePath = deps.basePath;
    this.resumeTtlMs = deps.resumeTtlMs;
    this.confirmedLink = deps.confirmedLink;
    this.logger = deps.logger ?? noopAuthLogger;
  }

  async get(key: string): Promise<CredentialValue | undefined> {
    const sub = this.resolveSub();
    if (!sub) return undefined;
    return this.vault.get(sub, key);
  }

  async list(): Promise<string[]> {
    const sub = this.resolveSub();
    if (!sub) return [];
    return this.vault.list(sub);
  }

  async requireConnect(options: RequireConnectOptions): Promise<RequireConnectResult> {
    const { key, context } = options;
    const sub = this.resolveSub();
    if (!sub) {
      return {
        connected: false,
        key,
        resumeUrl: '',
        signInRequired: true,
        message: `Sign in to this server to connect credential "${key}".`,
      };
    }
    const existing = await this.vault.get(sub, key);
    if (existing) {
      return { connected: true, key, credential: existing };
    }

    const account = this.resolveAccount?.();
    const exp = Date.now() + (this.resumeTtlMs ?? DEFAULT_RESUME_TTL_MS);
    const confirm = this.confirmedLink?.(key, { jti: randomUUID(), exp });
    const token = signCredentialResumeToken(
      {
        sub,
        key,
        server: this.serverName,
        context,
        ...(account !== undefined && { account }),
        ttlMs: this.resumeTtlMs,
        confirm,
      },
      this.signingSecret,
    );
    const resumeUrl = buildCredentialResumeUrl(this.basePath, token);
    this.logger.debug(
      `CredentialsAccessor: credential "${escapeControlCharacters(key)}" not connected; issued resume link`,
    );
    const answer: CredentialNotConnected = {
      connected: false,
      key,
      resumeUrl,
      message:
        `Credential "${key}" is not connected. Open the resume URL to connect it.` +
        (confirm ? ' The page asks for a confirmation code, which only the user is shown.' : ''),
    };
    if (confirm) {
      const code = connectConfirmationCode(this.signingSecret, confirm.jti);
      // Not enumerable, so a tool that returns or logs the whole answer passes no code on with the link
      Object.defineProperty(answer, 'confirmation', { value: { code, linkId: confirm.jti }, enumerable: false });
    }
    return answer;
  }
}
