import { App } from '@frontmcp/sdk';

import FetchUrlTool from './tools/fetch-url.tool';
import FetchWithProviderTool from './tools/fetch-with-provider.tool';
import PingTool from './tools/ping.tool';
import SlowTool from './tools/slow.tool';

@App({
  name: 'secure',
  description: 'Secure-by-default E2E tools',
  tools: [PingTool, SlowTool, FetchUrlTool, FetchWithProviderTool],
})
export class SecureApp {}
