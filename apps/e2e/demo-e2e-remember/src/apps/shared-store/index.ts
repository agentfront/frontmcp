import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import RecallValueTool from '../memory/tools/recall-value.tool';
import RememberValueTool from '../memory/tools/remember-value.tool';
import SweepRacingReplaceTool from './tools/sweep-racing-replace.tool';

const sqlitePath = process.env['REMEMBER_E2E_SQLITE'];
const redisUrl = process.env['REMEMBER_E2E_REDIS_URL'];
const retention = { session: 3600, sweepEvery: '1h' };

/** Remember on the store `REMEMBER_E2E_STORE` names: `memory`, or the generic store on SQLite, Redis or memory. */
const remember =
  process.env['REMEMBER_E2E_STORE'] === 'memory'
    ? RememberPlugin.init({ type: 'memory', retention })
    : RememberPlugin.init({
        type: 'storage',
        storage: sqlitePath
          ? { type: 'sqlite', sqlite: { path: sqlitePath } }
          : redisUrl
            ? { type: 'redis', redis: { url: redisUrl } }
            : { type: 'memory' },
        retention,
      });

@App({
  name: 'shared-store',
  plugins: [remember],
  tools: [RememberValueTool, RecallValueTool, SweepRacingReplaceTool],
})
export class SharedStoreApp {}
