import { Tool, ToolContext } from '@frontmcp/sdk';

/** Two tools with a page of their own: the flag of the first is on, that of the second is off. */
@Tool({
  name: 'usage-chart',
  description: 'Usage as a chart (flag on)',
  inputSchema: {},
  featureFlag: 'beta-search',
  ui: { template: '<div id="usage-chart">usage</div>', servingMode: 'static' },
})
export class UsageChartTool extends ToolContext {
  async execute() {
    return { requests: 12 };
  }
}

@Tool({
  name: 'forecast-chart',
  description: 'Forecast as a chart (flag off)',
  inputSchema: {},
  featureFlag: 'experimental-agent',
  ui: { template: '<div id="forecast-chart">forecast</div>', servingMode: 'direct-url' },
})
export class ForecastChartTool extends ToolContext {
  async execute() {
    return { requests: 34 };
  }
}
