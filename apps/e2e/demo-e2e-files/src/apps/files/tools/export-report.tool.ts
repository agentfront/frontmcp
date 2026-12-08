import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'export_report',
  description: 'Exports a CSV report for download',
  inputSchema: { rows: z.number().int().min(1).max(1000), required: z.boolean().optional() },
  annotations: { title: 'Export report', readOnlyHint: true, idempotentHint: true },
})
export default class ExportReportTool extends ToolContext {
  async execute(input: { rows: number; required?: boolean }) {
    if (input.required) this.files.requireDownload();
    const csv = [
      'id,value',
      ...Array.from({ length: input.rows }, (_, index) => `${index + 1},${(index + 1) * 7}`),
    ].join('\n');
    const offered = await this.files.offer({ name: 'report.csv', mimeType: 'text/csv', data: csv });
    return offered.delivered
      ? `Exported report.csv (${offered.size} bytes) for download.`
      : `report.csv (${offered.size} bytes) was not delivered: this app can't receive files.`;
  }
}
