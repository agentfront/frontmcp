import { App } from '@frontmcp/sdk';

import PingTool from './tools/ping.tool';
import SlowTool from './tools/slow.tool';

@App({ name: 'secure', description: 'Secure-by-default E2E tools', tools: [PingTool, SlowTool] })
export class SecureApp {}
