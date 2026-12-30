import { isProduction } from '@frontmcp/utils';

import { normalizeApp } from '../app/app.utils';
import { type AppType, type FrontMcpLogger } from '../common';

interface AuthConfigShape {
  auth?: unknown;
  splitByApp?: boolean;
  apps?: readonly AppType[];
}

/** Say that a production server which sets no `auth` lets everyone call it. With `splitByApp`, each app can set its own. */
export function warnWithoutAuth(config: AuthConfigShape, logger: Pick<FrontMcpLogger, 'warn'> | undefined): void {
  if (!isProduction() || config.auth !== undefined) return;
  const appsWithoutAuth = (config.splitByApp ? (config.apps ?? []) : [])
    .map((app) => normalizeApp(app).metadata as { id?: string; name: string; auth?: unknown })
    .filter(({ auth }) => auth === undefined)
    .map(({ id, name }) => `"${id ?? name}"`);
  if (config.splitByApp && appsWithoutAuth.length === 0) return;
  const who = config.splitByApp ? `The apps ${appsWithoutAuth.join(', ')} set` : 'This server sets';
  logger?.warn(
    `${who} no auth, so anyone who reaches the server can call every tool. Set auth to the mode that fits ` +
      "('transparent', 'local', 'remote' or 'static'), or auth: { mode: 'public' } to keep it open; 2.0 refuses to " +
      'start in production without it.',
  );
}
