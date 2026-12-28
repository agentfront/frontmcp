/**
 * The `WagRegistry` service as tools and jobs reach it (`this.wagRegistry`): every call acts as the request's verified
 * caller, and every write is confirmed by that person through a form elicitation.
 */
import {
  RegistryForbiddenError,
  tenantOf,
  type AuthoritiesContextBuilder,
  type AuthoritiesEngine,
  type AuthoritiesMetadata,
  type WagRegistry,
  type WagRegistryActor,
  type WagRegistryAddResult,
  type WagRegistryApi,
  type WagRegistryEntryInput,
  type WagRegistryEntryPatch,
  type WagRegistryPage,
  type WagStoredEntry,
} from '@frontmcp/auth';
import { ProviderScope, type Token } from '@frontmcp/di';
import { internalZ as z } from '@frontmcp/lazy-zod';

import type { ProviderType } from '../../common';
import type { ContextExtension } from '../../common/metadata/plugin.metadata';
import { type FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import type { NotificationService } from '../../notification';
import { clientAsksByFormElicitation } from '../vault/auth-providers.connect';

/**
 * The request's `WagRegistry` (`this.wagRegistry`), acting as the request's caller.
 * @experimental
 */
export const WAG_REGISTRY = Symbol.for('frontmcp:WAG_REGISTRY') as Token<WagRegistryApi>;

/**
 * What a request's registry is built from.
 * @experimental
 */
export interface WagRegistryContextDeps {
  registry: WagRegistry;
  /** `auth.assertionGrants.registry.admins`. */
  admins: AuthoritiesMetadata;
  /** The scope's authorities engine, read per call. */
  engine: () => AuthoritiesEngine;
  contextBuilder: () => AuthoritiesContextBuilder;
  /** Whether the request's client can show a form elicitation. */
  asksByFormElicitation: (ctx: FrontMcpContext) => boolean;
}

/**
 * The registry of one request: who calls is read from the verified request, never passed in.
 * @experimental
 */
export class ContextWagRegistry implements WagRegistryApi {
  private actorPromise?: Promise<WagRegistryActor>;

  constructor(
    private readonly ctx: FrontMcpContext,
    private readonly deps: WagRegistryContextDeps,
  ) {}

  async add(entry: WagRegistryEntryInput): Promise<WagRegistryAddResult> {
    return this.deps.registry.add(await this.actor(), entry);
  }

  async update(id: string, patch: WagRegistryEntryPatch): Promise<WagStoredEntry> {
    return this.deps.registry.update(await this.actor(), id, patch);
  }

  async approve(id: string, options?: { version?: number }): Promise<WagStoredEntry> {
    const confirm = (prompt: string, writeKey: string) =>
      this.confirm(this.approvalPrompt(id, prompt, writeKey), writeKey);
    return this.deps.registry.approve({ ...(await this.actor()), confirm }, id, options);
  }

  async disable(id: string): Promise<WagStoredEntry> {
    return this.deps.registry.disable(await this.actor(), id);
  }

  async remove(id: string): Promise<void> {
    return this.deps.registry.remove(await this.actor(), id);
  }

  async get(id: string): Promise<WagStoredEntry | undefined> {
    return this.deps.registry.get(await this.actor(), id);
  }

  async list(options?: { cursor?: string; limit?: number }): Promise<WagRegistryPage> {
    return this.deps.registry.list(await this.actor(), options);
  }

  private actor(): Promise<WagRegistryActor> {
    this.actorPromise ??= this.resolveActor();
    return this.actorPromise;
  }

  private async resolveActor(): Promise<WagRegistryActor> {
    const { ctx, deps } = this;
    const authInfo = ctx.authInfo as Parameters<AuthoritiesContextBuilder['build']>[0];
    const evaluation = deps.contextBuilder().build(authInfo);
    const sub = evaluation.user.sub ?? '';
    const kind = evaluation.user.principal ?? 'anonymous';
    const tenant = tenantOf(authInfo);
    return {
      sub,
      kind,
      ...(tenant !== undefined && { tenant }),
      registryAdmin: kind === 'person' && sub !== '' && (await this.passesAdmins(evaluation)),
      requestId: ctx.requestId,
      confirm: (prompt, writeKey) => this.confirm(prompt, writeKey),
    };
  }

  private async passesAdmins(evaluation: ReturnType<AuthoritiesContextBuilder['build']>): Promise<boolean> {
    try {
      return (await this.deps.engine().evaluate(this.deps.admins, evaluation)).granted;
    } catch {
      return false;
    }
  }

  /** The prompt of an approval; it says so when an earlier round of the request asked for another version. */
  private approvalPrompt(id: string, prompt: string, writeKey: string): string {
    const exchange = this.ctx.getMrtrExchange();
    const name = `wag-registry-approve:${id}`;
    const askedKey = exchange?.carried?.(name);
    exchange?.carry?.(name, askedKey ?? writeKey);
    const isChanged = askedKey !== undefined && askedKey !== writeKey;
    return isChanged ? `The entry changed since you were asked: read it again first. ${prompt}` : prompt;
  }

  /** Ask the person by form elicitation, one answer per write; a client that cannot show one is refused. */
  private async confirm(prompt: string, writeKey: string): Promise<boolean> {
    const { ctx } = this;
    if (!this.deps.asksByFormElicitation(ctx)) {
      throw new RegistryForbiddenError(
        'A registry write needs the person to confirm it, and this client cannot show a form elicitation',
      );
    }
    const exchange = ctx.getMrtrExchange();
    if (exchange) {
      const answer = exchange.resolveElicitation(
        { message: prompt, requestedSchema: { type: 'object', properties: {} }, mode: 'form' },
        `wag-registry-confirm:${writeKey}`,
      );
      return answer.status === 'accept';
    }
    const transport = ctx.transport;
    if (!transport) {
      throw new RegistryForbiddenError(
        'A registry write needs the person to confirm it, and this request has no client',
      );
    }
    return (await transport.elicit(prompt, z.object({}), { mode: 'form' })).status === 'accept';
  }
}

/**
 * The DI provider of `this.wagRegistry`: one registry per request context.
 * @experimental
 */
export function createWagRegistryProviders(deps: WagRegistryContextDeps): ProviderType[] {
  return [
    {
      provide: WAG_REGISTRY as Token,
      inject: () => [FRONTMCP_CONTEXT] as const,
      useFactory: (ctx: FrontMcpContext) => new ContextWagRegistry(ctx, deps),
      scope: ProviderScope.CONTEXT,
      name: 'WagRegistry',
    },
  ];
}

/**
 * Whether the request's client can show a form elicitation, on a server with `elicitation.enabled`; read per request.
 * @experimental
 */
export function wagRegistryElicitationCheck(
  notifications: () => Pick<NotificationService, 'elicitationEnabled' | 'getClientCapabilities'> | undefined,
): (ctx: FrontMcpContext) => boolean {
  return (ctx) => {
    const service = notifications();
    return service !== undefined && clientAsksByFormElicitation(service, ctx);
  };
}

declare module '../../common/interfaces/execution-context.interface' {
  interface ExecutionContextBase {
    /**
     * The store-backed registry of Workload Identity Provider entries (`auth.assertionGrants.registry`), acting as
     * the request's caller. Writes need a person who confirms them by elicitation.
     * @experimental
     */
    readonly wagRegistry: WagRegistryApi;
  }
}

/**
 * `this.wagRegistry` on tools, resources, prompts and jobs.
 * @experimental
 */
export const wagRegistryContextExtension: ContextExtension = {
  property: 'wagRegistry',
  token: WAG_REGISTRY,
  errorMessage:
    'The WAG registry is not available. Set auth.assertionGrants.registry in local or remote mode to enable it.',
};
