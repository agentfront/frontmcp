import { LogLevel } from '@frontmcp/sdk';

import { CallerApp, callerTools } from './apps/caller';

/** A public server whose tools describe their caller, shared by its HTTP entry point and the in-process tests. */
const shared = {
  info: { name: 'Demo E2E Direct Caller', version: '0.1.0' },
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public' as const },
};

export const callerConfig = { ...shared, apps: [CallerApp] };

/** The same tools as `create()` takes them, on its own synthetic app. */
export const callerCreateConfig = { ...shared, tools: callerTools };
