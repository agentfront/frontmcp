import { RememberPlugin, type RememberGlobalWrite } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

// Who may write global memory through the tools; unset keeps the default ('none')
const write = process.env['REMEMBER_GLOBAL_WRITE'] as RememberGlobalWrite | undefined;

@App({
  name: 'global-memory',
  plugins: [
    RememberPlugin.init({
      type: 'memory',
      encryption: { enabled: false },
      tools: { enabled: true, ...(write && { global: { write } }) },
    }),
  ],
})
export class GlobalMemoryApp {}
