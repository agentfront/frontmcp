import { App } from '@frontmcp/sdk';

import WhoamiTool from './tools/whoami.tool';

@App({ name: 'Chat', description: 'Reports who an agent acts for', tools: [WhoamiTool] })
export class ChatApp {}
