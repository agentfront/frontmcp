import { RememberPlugin } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

import EraseOwnerTool from './tools/erase-owner.tool';
import OwnerIndexTool from './tools/owner-index.tool';
import RememberAsTool from './tools/remember-as.tool';
import SeedValuesTool from './tools/seed-values.tool';

const redisHost = process.env['REMEMBER_E2E_REDIS_HOST'];
const store = redisHost
  ? { type: 'redis' as const, config: { host: redisHost, port: Number(process.env['REMEMBER_E2E_REDIS_PORT']) } }
  : {
      type: 'storage' as const,
      storage: { type: 'sqlite' as const, sqlite: { path: process.env['REMEMBER_E2E_SQLITE'] ?? ':memory:' } },
    };

/**
 * Remember on Redis (`REMEMBER_E2E_REDIS_HOST`), else the generic store on a SQLite file: with
 * `REMEMBER_E2E_PHASE=seed` as a server before 2.0 left it (no quota, no retention, so no owner index), else upgraded,
 * with a quota, retention and the reindex duty.
 */
const remember =
  process.env['REMEMBER_E2E_PHASE'] === 'seed'
    ? RememberPlugin.init(store)
    : RememberPlugin.init({
        ...store,
        quota: { maxEntries: 2 },
        retention: { session: 3600, user: 3600 },
        reindex: { every: '1s' },
      });

@App({
  name: 'reindex',
  plugins: [remember],
  tools: [SeedValuesTool, RememberAsTool, OwnerIndexTool, EraseOwnerTool],
})
export class ReindexApp {}
