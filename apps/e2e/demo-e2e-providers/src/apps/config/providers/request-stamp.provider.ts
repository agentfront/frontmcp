import { FRONTMCP_CONTEXT, ProviderScope, type FrontMcpContext, type ProviderType } from '@frontmcp/sdk';

/** What a CONTEXT factory built from the request context it was given. */
export abstract class RequestStamp {
  abstract readonly requestId: string;
}

/** A CONTEXT factory that injects FRONTMCP_CONTEXT: it must be built from each request's own context. */
export const requestStampProvider: ProviderType = {
  provide: RequestStamp,
  name: 'RequestStamp',
  scope: ProviderScope.CONTEXT,
  inject: () => [FRONTMCP_CONTEXT] as const,
  useFactory: (ctx: FrontMcpContext): RequestStamp => ({ requestId: ctx.requestId }),
};
