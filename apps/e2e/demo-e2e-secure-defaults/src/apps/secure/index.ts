import { App } from '@frontmcp/sdk';

import PingTool from './tools/ping.tool';

@App({ name: 'secure', description: 'Secure-by-default E2E tools', tools: [PingTool] })
export class SecureApp {}
