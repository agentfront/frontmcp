import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** A tool whose template returns a chart, which the page draws with Chart.js. */
@Tool({
  name: 'sales-chart',
  description: 'Show the sales of each quarter.',
  inputSchema: {},
  outputSchema: { sales: z.array(z.number()) },
  ui: {
    servingMode: 'inline',
    template: ({ output }) =>
      ({
        type: 'bar',
        data: { labels: ['Q1', 'Q2'], datasets: [{ label: 'Sales', data: (output as { sales: number[] }).sales }] },
      }) as unknown as string,
  },
})
export default class SalesChartTool extends ToolContext {
  async execute() {
    return { sales: [3, 5] };
  }
}
