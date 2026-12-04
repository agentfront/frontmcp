import * as path from 'path';

import { z } from '@frontmcp/lazy-zod';
import { App, ConfigPlugin, Tool, ToolContext } from '@frontmcp/sdk';

/** Number and boolean fields, read from the app's `.env` (MAXCONNECTIONS, FEATUREFLAG) and the process (DESK_*). */
export const typedConfigSchema = z.object({
  maxconnections: z.number(),
  featureflag: z.boolean(),
  desk: z.object({
    pagesize: z.number(),
    debug: z.boolean(),
    name: z.string(),
  }),
});

@Tool({
  name: 'get-typed-config',
  description: 'Return the typed settings with the type each one arrived as',
  inputSchema: {},
})
class GetTypedConfigTool extends ToolContext {
  async execute() {
    const values = {
      maxconnections: this.config.get('maxconnections' as never) as unknown,
      featureflag: this.config.get('featureflag' as never) as unknown,
      pagesize: this.config.get('desk.pagesize' as never) as unknown,
      debug: this.config.get('desk.debug' as never) as unknown,
      name: this.config.get('desk.name' as never) as unknown,
    };
    return Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, type: typeof value }]),
    ) as Record<string, { value: unknown; type: string }>;
  }
}

@App({
  name: 'typed',
  plugins: [ConfigPlugin.init({ schema: typedConfigSchema, basePath: path.resolve(__dirname, '../../..') })],
  tools: [GetTypedConfigTool],
})
export class TypedConfigApp {}
