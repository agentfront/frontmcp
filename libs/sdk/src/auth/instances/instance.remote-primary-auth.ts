import { JwksService } from '@frontmcp/auth';

import { FrontMcpAuth, isPublicUrlPinned, ProviderScope, type ScopeEntry, type ServerRequest } from '../../common';
import { type TransparentAuthOptions } from '../../common/types/options/auth';
import type ProviderRegistry from '../../provider/provider.registry';
import { oauthConnectFlow } from '../flows/oauth-flows';
import SessionVerifyFlow from '../flows/session.verify.flow';
import WellKnownJwksFlow from '../flows/well-known.jwks.flow';
import WellKnownAsFlow from '../flows/well-known.oauth-authorization-server.flow';
import WellKnownPrmFlow from '../flows/well-known.prm.flow';
import {
  severalAllowedHostsStrictWarning,
  severalAllowedHostsWarning,
  strictRequestHost,
} from '../request-host-checks';
import { warnIfJwtSecretIsShort } from '../short-jwt-secret';
import { acceptsLoopbackAudience, checkedAllowedHosts, severalAllowedHostnames } from '../transparent-audience';

export class RemotePrimaryAuth extends FrontMcpAuth<TransparentAuthOptions> {
  override ready: Promise<void>;
  private jwks = new JwksService();

  constructor(
    private readonly scope: ScopeEntry,
    private readonly providers: ProviderRegistry,
    options: TransparentAuthOptions,
  ) {
    super(options);
    this.ready = this.initialize();
  }

  override fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  override validate(request: ServerRequest): Promise<void> {
    return Promise.resolve();
  }

  get issuer(): string {
    return this.options.provider;
  }

  protected async initialize() {
    const scope = this.providers.getActiveScope();

    this.providers.injectProvider({
      value: this.jwks,
      metadata: {
        scope: ProviderScope.GLOBAL,
        name: 'auth:jwk-service',
      },
      provide: JwksService,
    });

    await this.registerAuthFlows(scope);
    this.warnWithoutConfiguredAudience(scope);
    this.warnOfSeveralAllowedHosts(scope);
    this.describeAudienceRequirement(scope);
    warnIfJwtSecretIsShort(scope.logger, scope.metadata.authProvidersVault);
    if (this.options.resourceMetadata?.clientId === true && !this.options.clientId) {
      scope.logger.warn(
        'auth.resourceMetadata.clientId is true but auth.clientId is not set, so the protected resource metadata ' +
          'names no client_id. Set auth.clientId, or give resourceMetadata.clientId the client id itself.',
      );
    }
    return Promise.resolve();
  }

  /** Warn once at startup when nothing configures the token audience: say what this server accepts, and what to set. */
  private warnWithoutConfiguredAudience(scope: ScopeEntry): void {
    if (this.options.expectedAudience || isPublicUrlPinned() || checkedAllowedHosts(scope)?.length) {
      return;
    }
    scope.logger.warn(
      `Transparent auth has no configured token audience, so ${this.unconfiguredAudienceBehaviour()}. Set ` +
        'auth.expectedAudience to the audience your identity provider puts in tokens (or set FRONTMCP_PUBLIC_URL, ' +
        'or list the server host in security.dnsRebindingProtection.allowedHosts or FRONTMCP_ALLOWED_HOSTS).',
    );
  }

  /** Warn once when the audience comes from allowed hosts that name several hosts. */
  private warnOfSeveralAllowedHosts(scope: ScopeEntry): void {
    if (this.options.expectedAudience || isPublicUrlPinned() || this.options.audienceFromRequestHost) return;
    const hostnames = severalAllowedHostnames(scope);
    if (hostnames.length === 0) return;
    scope.logger.warn(
      strictRequestHost(scope) ? severalAllowedHostsStrictWarning(hostnames) : severalAllowedHostsWarning(hostnames),
    );
  }

  /** Say at startup whether a token with no `aud` claim is refused, and how to change that. */
  private describeAudienceRequirement(scope: ScopeEntry): void {
    if (this.options.requireAudience === false) {
      scope.logger.warn(
        'auth.requireAudience is false, so a provider token that carries no aud claim is accepted, whichever service ' +
          'it was issued for. Remove it once your identity provider puts an aud claim in its tokens.',
      );
      return;
    }
    if (this.options.requireAudience === undefined) {
      scope.logger.info(
        'Transparent auth refuses provider tokens that carry no aud claim. If your identity provider issues tokens ' +
          'without one, set auth.requireAudience: false to accept them.',
      );
    }
  }

  private unconfiguredAudienceBehaviour(): string {
    if (this.options.audienceFromRequestHost) {
      return 'each token is checked against the host the request names, which the client chooses (audienceFromRequestHost)';
    }
    if (acceptsLoopbackAudience()) {
      return "tokens that carry an aud claim are accepted only for this server's loopback address (NODE_ENV is development or test)";
    }
    return 'tokens that carry an aud claim are refused (NODE_ENV is not development or test)';
  }

  private async registerAuthFlows(scope: ScopeEntry) {
    await scope.registryFlows(
      WellKnownPrmFlow /** /.well-known/oauth-protected-resource */,
      WellKnownAsFlow /** /.well-known/oauth-authorization-server */,
      WellKnownJwksFlow /** /.well-known/jwks.json */,
      SessionVerifyFlow /** Session verification flow */,
    );
    // The connect pages of the authProvidersVault providers that declare connect
    if (scope.metadata.authProvidersVault?.providers?.some((provider) => provider.connect)) {
      await scope.registryFlows(oauthConnectFlow);
    }
  }
}
