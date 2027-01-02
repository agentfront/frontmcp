import { z } from '@frontmcp/lazy-zod';
import { isProduction } from '@frontmcp/utils';

import { policyOriginOf, policySourceOf } from './html/page-csp';

/** Where the page loads a file from: an `https:` URL (`http:` on this machine), or a path of this server. */
const cdnUrlSchema = z.string().refine((url) => policySourceOf(url) !== undefined, {
  message: 'a dashboard cdn URL has to be an https: URL with the name of one host, or a path that starts with "/"',
});

/**
 * CDN configuration for loading dashboard UI from external sources.
 */
export const cdnConfigSchema = z.object({
  /** Base URL for the dashboard UI bundle (e.g., https://esm.sh/@frontmcp/dashboard-ui@1.0.0) */
  entrypoint: cdnUrlSchema.optional(),
  /** React CDN URL */
  react: cdnUrlSchema.default('https://esm.sh/react@19.3.1'),
  /** React DOM CDN URL */
  reactDom: cdnUrlSchema.default('https://esm.sh/react-dom@19.3.1?external=react'),
  /** React DOM client CDN URL */
  reactDomClient: cdnUrlSchema.default('https://esm.sh/react-dom@19.3.1/client?external=react'),
  /** React JSX runtime CDN URL */
  reactJsxRuntime: cdnUrlSchema.default('https://esm.sh/react@19.3.1/jsx-runtime'),
  /** React Router CDN URL */
  reactRouter: cdnUrlSchema.default('https://esm.sh/react-router-dom@7.18.8?external=react,react-dom'),
  /** XYFlow (React Flow) CDN URL */
  xyflow: cdnUrlSchema.default('https://esm.sh/@xyflow/react@13.1.0?external=react,react-dom'),
  /** Dagre layout library CDN URL */
  dagre: cdnUrlSchema.default('https://esm.sh/dagre@0.8.5'),
  /** XYFlow CSS URL */
  xyflowCss: cdnUrlSchema.default('https://esm.sh/@xyflow/react@13.1.0/dist/style.css'),
  /**
   * Further origins the page may load from, such as `https://api.example.com`, when your `entrypoint`, or a
   * library, loads scripts from hosts that no other URL here names, or your `entrypoint` loads data from them. The page's
   * Content-Security-Policy refuses every other host.
   */
  origins: z
    .array(
      z.string().refine((origin) => policyOriginOf(origin) !== undefined, {
        message: 'a dashboard cdn origin has to be an https: URL with the name of one host',
      }),
    )
    .default([]),
});

/** CDN config type */
export type CdnConfig = z.output<typeof cdnConfigSchema>;

/**
 * Authentication configuration for dashboard access.
 */
export const dashboardAuthSchema = z
  .object({
    /** Enable authentication (default: false) */
    enabled: z.boolean().default(false),
    /**
     * Secret token. Presented as `Authorization: Bearer <token>` (preferred) or
     * `?token=<token>`. Required when `enabled` is true.
     */
    token: z.string().min(1).optional(),
  })
  .refine((value) => !value.enabled || Boolean(value.token), {
    // Fail at startup rather than serve an "authenticated" dashboard with
    // nothing to authenticate against (GHSA-rgxj-434m-vxh3).
    message: 'dashboard auth.enabled requires auth.token to be set',
    path: ['token'],
  });

/** Dashboard auth type */
export type DashboardAuth = z.output<typeof dashboardAuthSchema>;

/**
 * Dashboard plugin options schema.
 */
export const dashboardPluginOptionsSchema = z.object({
  /** Enable/disable dashboard (undefined = auto: enabled in dev, disabled in prod) */
  enabled: z.boolean().optional(),
  /** Base path for dashboard routes (default: /dashboard) */
  basePath: z.string().default('/dashboard'),
  /** Authentication configuration */
  auth: dashboardAuthSchema.optional().transform((v) => dashboardAuthSchema.parse(v ?? {})),
  /** CDN configuration for UI loading */
  cdn: cdnConfigSchema.optional().transform((v) => cdnConfigSchema.parse(v ?? {})),
});

/** Dashboard plugin options (parsed/validated) */
export type DashboardPluginOptions = z.output<typeof dashboardPluginOptionsSchema>;

/** Dashboard plugin options input (before validation) */
export type DashboardPluginOptionsInput = z.input<typeof dashboardPluginOptionsSchema>;

/** Default dashboard plugin options */
export const defaultDashboardPluginOptions: DashboardPluginOptionsInput = {
  basePath: '/dashboard',
  auth: { enabled: false },
  cdn: {},
};

/**
 * Check if dashboard is enabled based on options and environment.
 */
export function isDashboardEnabled(options: DashboardPluginOptions): boolean {
  if (options.enabled !== undefined) {
    return options.enabled;
  }
  // Auto-detect: on only in development (NODE_ENV development or test, or FRONTMCP_DEV=1)
  return !isProduction();
}

/** The startup warning for a dashboard turned on without its own auth outside development, if it is. */
export function openDashboardWarning(
  options: DashboardPluginOptions,
  production: boolean = isProduction(),
): string | undefined {
  if (!production || !(options.enabled ?? !production) || options.auth?.enabled) return undefined;
  return (
    `[frontmcp:dashboard] The dashboard at ${options.basePath} is on without auth outside development (NODE_ENV is ` +
    'not development or test): every caller the server lets in reads the tools, resources and prompts of every app. ' +
    'Set auth: { enabled: true, token } in DashboardPlugin.init(), or remove enabled: true.'
  );
}
