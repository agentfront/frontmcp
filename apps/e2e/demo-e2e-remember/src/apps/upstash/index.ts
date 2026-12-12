import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import RecallValueTool from '../memory/tools/recall-value.tool';
import RememberValueTool from '../memory/tools/remember-value.tool';

/** Remember on Upstash at `REMEMBER_E2E_UPSTASH_URL`, with a quota, so each value gets an owner index entry. */
const remember = RememberPlugin.init({
  type: 'upstash',
  url: process.env['REMEMBER_E2E_UPSTASH_URL'],
  token: process.env['REMEMBER_E2E_UPSTASH_TOKEN'],
  encryption: { enabled: false },
  quota: { maxBytes: 600 },
});

@App({
  name: 'upstash',
  plugins: [remember],
  tools: [RememberValueTool, RecallValueTool],
})
export class UpstashApp {}
