import { FrontMcp } from '@frontmcp/sdk';

import { serverConfig } from './config.js';

const rawPort = parseInt(process.env['PORT'] ?? '3122', 10);
const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3122;

// The channels app with channel-reply refused to requests without a session
@FrontMcp({
  ...serverConfig,
  channels: { enabled: true, replyRequiresSubscription: true },
  http: { port },
})
export default class ReplyStrictServer {}
