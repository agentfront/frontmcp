import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import RecallValueTool from '../memory/tools/recall-value.tool';
import RememberValueTool from '../memory/tools/remember-value.tool';
import DeleteMyAccountTool from './tools/delete-my-account.tool';
import EraseUserTool from './tools/erase-user.tool';

@App({
  name: 'erasure',
  plugins: [RememberPlugin.init({ type: 'memory' })],
  tools: [RememberValueTool, RecallValueTool, EraseUserTool, DeleteMyAccountTool],
})
export class ErasureApp {}
