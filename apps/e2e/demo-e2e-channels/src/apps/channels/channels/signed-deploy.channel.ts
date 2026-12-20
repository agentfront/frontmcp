import { Channel, ChannelContext, type ChannelNotification } from '@frontmcp/sdk';

/** The secret the e2e tests sign `/hooks/signed-deploy` requests with. */
export const SIGNED_DEPLOY_HOOK_SECRET = 'e2e-signed-deploy-hook-secret-0123456789';

@Channel({
  name: 'signed-deploys',
  description: 'Deployment notifications from a signed webhook',
  source: { type: 'webhook', path: '/hooks/signed-deploy', auth: { type: 'hmac', secret: SIGNED_DEPLOY_HOOK_SECRET } },
})
export class SignedDeployChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const { body } = payload as { body: { status: string; version: string } };
    return { content: `Signed deploy ${body.status}: ${body.version}` };
  }
}
