import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import ListMemoriesTool from '../memory/tools/list-memories.tool';
import RememberValueTool from '../memory/tools/remember-value.tool';

@App({
  name: 'long-prefix',
  plugins: [
    RememberPlugin.init({
      type: 'memory',
      // Escaped, the prefix fills a whole 500-character glob: listings scan a shorter start and check the rest
      keyPrefix: ']'.repeat(250),
    }),
  ],
  tools: [RememberValueTool, ListMemoriesTool],
})
export class LongPrefixApp {}
