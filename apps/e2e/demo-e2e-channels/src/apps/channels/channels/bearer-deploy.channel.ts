import { Channel, ChannelContext, type ChannelNotification } from '@frontmcp/sdk';

/** The secret the e2e tests send in `Authorization: Bearer` to `/hooks/bearer-deploy`. */
export const BEARER_DEPLOY_HOOK_SECRET = 'e2e-bearer-deploy-hook-secret-0123456789';

@Channel({
  name: 'bearer-deploys',
  description: 'Deployment notifications from a webhook that sends a bearer secret',
  source: {
    type: 'webhook',
    path: '/hooks/bearer-deploy',
    auth: { type: 'bearer', secret: BEARER_DEPLOY_HOOK_SECRET },
  },
})
export class BearerDeployChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const { body } = payload as { body: { status: string; version: string } };
    return { content: `Bearer deploy ${body.status}: ${body.version}` };
  }
}
