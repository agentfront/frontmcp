import * as path from 'path';

import { App, ConfigPlugin } from '@frontmcp/sdk';

import GetConfigTool from '../config/tools/get-config.tool';

/** `CONFIG_E2E_ENV_PRECEDENCE`, when it names an `envPrecedence`; unset, the default order applies. */
function envPrecedenceFromEnv(): 'process' | 'file' | undefined {
  const value = process.env['CONFIG_E2E_ENV_PRECEDENCE'];
  return value === 'process' || value === 'file' ? value : undefined;
}

/** A ConfigPlugin without a schema that reads the app's `.env`, for which value wins when the environment has one too. */
@App({
  name: 'precedence',
  plugins: [
    ConfigPlugin.init({
      // The app's root, where its .env is
      basePath: path.resolve(__dirname, '../../..'),
      envPrecedence: envPrecedenceFromEnv(),
    }),
  ],
  tools: [GetConfigTool],
})
export class PrecedenceApp {}
