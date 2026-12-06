import { AuthorizationRequiredError, FlowHooksOf, Plugin } from '@frontmcp/sdk';

/** A tools/list whose `_meta` carries this key is refused until the caller authorizes the reports app. */
export const LISTING_NEEDS_AUTHORIZATION_META = 'proto/listing-needs-authorization';

const ListToolsHook = FlowHooksOf('tools:list-tools');

interface ListingRequest {
  rawInput?: { request?: { params?: { _meta?: Record<string, unknown> } } };
}

@Plugin({ name: 'listing-authorization' })
export class ListingAuthorizationPlugin {
  @ListToolsHook.Will('findTools')
  requireAuthorization(flowCtx: ListingRequest) {
    if (flowCtx.rawInput?.request?.params?._meta?.[LISTING_NEEDS_AUTHORIZATION_META] !== true) return;
    throw new AuthorizationRequiredError({
      appId: 'reports',
      toolId: 'tools/list',
      authUrl: 'https://proto.example.com/oauth/authorize?app=reports',
    });
  }
}
