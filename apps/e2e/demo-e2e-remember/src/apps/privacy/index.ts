import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import RecallValueTool from '../memory/tools/recall-value.tool';
import RememberValueTool from '../memory/tools/remember-value.tool';
import EraseSessionTool from './tools/erase-session.tool';
import ForgetEverythingTool from './tools/forget-everything.tool';
import MySessionTool from './tools/my-session.tool';

@App({
  name: 'privacy',
  plugins: [
    RememberPlugin.init({
      type: 'memory',
      // Glob characters in the prefix are matched literally when the quota lists the owner's values
      keyPrefix: 'privacy[e2e]*:',
      quota: { maxEntries: 3 },
      retention: { session: 2, sweepEvery: '1s' },
      tools: { enabled: true, prefix: 'llm_', allowedScopes: ['session'] },
    }),
  ],
  tools: [RememberValueTool, RecallValueTool, ForgetEverythingTool, EraseSessionTool, MySessionTool],
})
export class PrivacyApp {}
