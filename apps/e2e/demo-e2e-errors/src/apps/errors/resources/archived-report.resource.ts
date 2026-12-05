import { Resource, ResourceContext } from '@frontmcp/sdk';

/** A report the client is told, in a message it reads, to read elsewhere (#1704). */
@Resource({
  uri: 'errors://archived-report',
  name: 'Archived report',
  description: 'Fails with this.fail(message)',
  mimeType: 'text/plain',
})
export default class ArchivedReportResource extends ResourceContext {
  async execute(): Promise<never> {
    this.fail('This report is archived; read errors://codes instead.');
  }
}
