// file: libs/sdk/src/front-mcp/explicit-auth.check.ts

import { getRuntimeContext, isProduction } from '@frontmcp/utils';

import { normalizeApp } from '../app/app.utils';
import { type AppType } from '../common';
import { AuthModeRequiredError } from '../errors';

interface AuthConfigShape {
  auth?: unknown;
  splitByApp?: boolean;
  apps?: readonly AppType[];
}

/**
 * A production server that serves HTTP must say who may call it. Without `auth` it used to serve as
 * `auth: { mode: 'public' }`, open to anyone. A `splitByApp` server is covered when every app sets its own `auth`.
 * Development and tests, a server in a browser page, and the in-process entries (stdio, Direct, CLI) are not checked, nor
 * is `runUnixSocket()`, whose socket only the account of the server can open.
 *
 * @throws AuthModeRequiredError naming the setting, and the apps without one on a `splitByApp` server.
 */
export function assertExplicitAuth(config: AuthConfigShape, runtime = getRuntimeContext().runtime): void {
  if (!isProduction() || config.auth !== undefined || runtime === 'browser') return;
  if (config.splitByApp !== true) throw new AuthModeRequiredError();
  const appsWithoutAuth = (config.apps ?? [])
    .map((app) => normalizeApp(app).metadata)
    .filter((metadata) => (metadata as { auth?: unknown }).auth === undefined)
    .map((metadata) => metadata.id ?? metadata.name);
  if (appsWithoutAuth.length > 0) throw new AuthModeRequiredError(appsWithoutAuth);
}
