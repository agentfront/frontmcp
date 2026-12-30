import { JwksService, providerAddressProblem } from '@frontmcp/auth';

import { FrontMcpAuth, isPublicUrlPinned, ProviderScope, type ScopeEntry, type ServerRequest } from '../../common';
import { type TransparentAuthOptions } from '../../common/types/options/auth';
import { AuthConfigurationError } from '../../errors';
import type ProviderRegistry from '../../provider/provider.registry';
import { oauthConnectFlow } from '../flows/oauth-flows';
import SessionVerifyFlow from '../flows/session.verify.flow';
import { wellKnownAsFlow, wellKnownJwksFlow, wellKnownPrmFlow } from '../flows/well-known-flows';
import {
  acceptsLoopbackAudience,
  assertTransparentAudienceConfigured,
  checkedAllowedHosts,
  vercelAudienceUrl,
} from '../transparent-audience';
import { wagUpstreamNotice } from '../wag/wag-upstream-notice';

export class RemotePrimaryAuth extends FrontMcpAuth<TransparentAuthOptions> {
  override ready: Promise<void>;
  // Metadata is read only when the upstream's keys are looked up, so startup makes no request for the WAG notice
  private jwks = new JwksService({
    onProviderMetadata: wagUpstreamNotice((message) => this.scope.logger.info(message)),
  });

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
    const addressProblem = providerAddressProblem(this.options.provider);
    if (addressProblem) throw new AuthConfigurationError(`auth.provider ${this.options.provider} ${addressProblem}`);
    // Allowed hosts that name several hosts are several audiences unless one is configured (BC2-212)
    assertTransparentAudienceConfigured(this.options, scope);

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
    this.describeAudienceRequirement(scope);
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
    if (this.options.expectedAudience || isPublicUrlPinned()) {
      return;
    }
    // audienceFromRequestHost takes any host the request names, the allowed ones included: warn while it is set
    if (!this.options.audienceFromRequestHost) {
      if (checkedAllowedHosts(scope)?.length) return;
      const vercelUrl = vercelAudienceUrl(scope);
      if (vercelUrl) {
        scope.logger.info(
          `Transparent auth accepts tokens whose aud names this server at ${vercelUrl}, the address Vercel gives the ` +
            'project. Set FRONTMCP_PUBLIC_URL if clients use another domain, or auth.expectedAudience.',
        );
        return;
      }
    }
    scope.logger.warn(
      `Transparent auth has no configured token audience, so ${this.unconfiguredAudienceBehaviour()}. Set ` +
        'auth.expectedAudience to the audience your identity provider puts in tokens (or set FRONTMCP_PUBLIC_URL, ' +
        'or list the server host in security.dnsRebindingProtection.allowedHosts or FRONTMCP_ALLOWED_HOSTS).',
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
      wellKnownPrmFlow /** /.well-known/oauth-protected-resource */,
      wellKnownAsFlow /** /.well-known/oauth-authorization-server */,
      wellKnownJwksFlow /** /.well-known/jwks.json */,
      SessionVerifyFlow /** Session verification flow */,
    );
    // The connect pages of the authProvidersVault providers that declare connect
    if (scope.metadata.authProvidersVault?.providers?.some((provider) => provider.connect)) {
      await scope.registryFlows(oauthConnectFlow);
    }
  }
}
