import { z } from '@frontmcp/lazy-zod';
import { App, ConfigPlugin, Tool, ToolContext } from '@frontmcp/sdk';

const connectionSchema = z.object({ host: z.string(), port: z.number() });

/** The settings config.yml holds; all optional, so an empty config.yml is valid. */
export const yamlConfigSchema = z.object({
  primary: connectionSchema.optional(),
  replica: connectionSchema.optional(),
  releasedOn: z.date().optional(),
});

/** Each setting the e2e spec reads from config.yml, with the type it arrived as. */
@Tool({
  name: 'get-yaml-config',
  description: 'Return the settings read from config.yml with the type each one arrived as',
  inputSchema: {},
})
class GetYamlConfigTool extends ToolContext {
  async execute() {
    const paths = ['primary.host', 'primary.port', 'replica.host', 'replica.port', 'releasedOn'];
    return Object.fromEntries(
      paths.map((key) => {
        const value = this.config.get(key as never) as unknown;
        return [
          key,
          value instanceof Date ? { value: value.toISOString(), type: 'date' } : { value, type: typeof value },
        ];
      }),
    ) as Record<string, { value: unknown; type: string }>;
  }
}

/** A ConfigPlugin that reads config.yml from `CONFIG_E2E_YAML_DIR`, or the one next to this file. */
@App({
  name: 'yaml',
  plugins: [
    ConfigPlugin.init({
      schema: yamlConfigSchema,
      basePath: process.env['CONFIG_E2E_YAML_DIR'] ?? __dirname,
      loadYaml: true,
      strict: true,
    }),
  ],
  tools: [GetYamlConfigTool],
})
export class YamlConfigApp {}
