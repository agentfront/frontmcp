/**
 * @file health.routes.ts
 * @description HTTP route registration for health and readiness endpoints.
 */

import { getRuntimeContext } from '@frontmcp/utils';

import type { HealthOptionsInterface } from '../common';
import { sdkHttpHandler } from '../server/sdk-http-handler';
import type { HealthService } from './health.service';

/**
 * Minimal server interface for route registration.
 * Avoids importing the full FrontMcpServerInstance to prevent circular dependencies.
 */
export interface HealthRouteServer {
  registerRoute(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD',
    path: string,
    handler: (req: unknown, res: { status(code: number): { json(payload: unknown): void } }) => Promise<void> | void,
  ): void;
}

/**
 * Said once at startup by a server with `health.enabled: false` and no `health.keepLegacyRoute`, whose
 * legacy `/health` answers 404 although the option's documentation said it stays.
 */
export const LEGACY_HEALTH_ROUTE_OFF_WARNING =
  'health.enabled is false, so GET /health answers 404, as /healthz and /readyz do. Set ' +
  "health.keepLegacyRoute: true to keep GET /health ({ status: 'ok' }), or false to keep this without " +
  'the warning. In 2.0 health.enabled: false keeps GET /health.';

/** Whether health is off and the legacy `/health` stays (`health.keepLegacyRoute`). */
export function keepsLegacyHealthRoute(config: HealthOptionsInterface = {}): boolean {
  return config.enabled === false && config.keepLegacyRoute === true;
}

/** Whether health is off and nothing says what `/health` should do, so the 1.x 404 applies with a warning. */
export function warnsOfLegacyHealthRoute(config: HealthOptionsInterface = {}): boolean {
  return config.enabled === false && config.keepLegacyRoute === undefined;
}

/** The liveness and readiness paths the server answers; none when health is off. */
export function servedHealthPaths(config: HealthOptionsInterface = {}): string[] {
  if (config.enabled === false) return [];
  return [config.healthzPath ?? '/healthz', config.readyzPath ?? '/readyz'];
}

/**
 * Determine if the readyz endpoint should be enabled based on runtime.
 *
 * Auto-detection rules (when readyz.enabled is not explicitly set):
 * - Edge/Cloudflare/Vercel (serverless): disabled (no persistent connections)
 * - Node.js, Bun, Deno, Browser: enabled
 */
export function isReadyzEnabled(config: HealthOptionsInterface): boolean {
  if (config.readyz?.enabled !== undefined) {
    return config.readyz.enabled;
  }
  const ctx = getRuntimeContext();
  return ctx.runtime !== 'edge' && ctx.deployment !== 'serverless';
}

/**
 * Register health and readiness HTTP routes on the server.
 *
 * Registers:
 * - `GET /healthz` (or custom path) — liveness probe
 * - `GET /readyz` (or custom path) — readiness probe (runtime-conditional)
 * - `GET /health` — legacy alias for /healthz (backwards compatibility)
 */
export function registerHealthRoutes(
  server: HealthRouteServer,
  healthService: HealthService,
  config: HealthOptionsInterface,
): void {
  const healthzPath = config.healthzPath ?? '/healthz';
  const readyzPath = config.readyzPath ?? '/readyz';

  // Liveness probe
  server.registerRoute(
    'GET',
    healthzPath,
    sdkHttpHandler(async (_req, res) => {
      const response = healthService.getHealthz();
      res.status(response.status === 'ok' ? 200 : 503).json(response);
    }),
  );

  // Legacy /health alias (backwards compatibility)
  if (healthzPath !== '/health') {
    server.registerRoute(
      'GET',
      '/health',
      sdkHttpHandler(async (_req, res) => {
        const response = healthService.getHealthz();
        res.status(response.status === 'ok' ? 200 : 503).json(response);
      }),
    );
  }

  // Readiness probe (runtime-conditional)
  if (isReadyzEnabled(config)) {
    server.registerRoute(
      'GET',
      readyzPath,
      sdkHttpHandler(async (_req, res) => {
        const response = await healthService.getReadyz();
        res.status(response.status === 'ready' ? 200 : 503).json(response);
      }),
    );
  }
}
