/**
 * Small Weather Tool - a `{ file }` React widget whose page is minified (`ui.fileBundleOptions`).
 */
import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'small-weather',
  description: 'Get weather with a React widget whose page is minified',
  inputSchema: { location: z.string().describe('City name') },
  ui: {
    servingMode: 'static',
    template: { file: 'apps/e2e/demo-e2e-ui/src/apps/widgets/tools/react-weather.ui.tsx' },
    fileBundleOptions: { minify: true },
  },
})
export default class SmallWeatherTool extends ToolContext {
  async execute(input: { location: string }) {
    return { location: input.location, temperature: 20, units: 'celsius', conditions: 'sunny', icon: 'sunny' };
  }
}
