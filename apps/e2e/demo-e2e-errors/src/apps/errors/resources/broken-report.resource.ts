import { Resource, ResourceContext } from '@frontmcp/sdk';

/** A report whose read fails with a plain error passed to this.fail() (#1704). */
@Resource({
  uri: 'errors://broken-report',
  name: 'Broken report',
  description: 'Fails with this.fail(new Error())',
  mimeType: 'text/plain',
})
export default class BrokenReportResource extends ResourceContext {
  async execute(): Promise<never> {
    this.fail(new Error('the report store is down'));
  }
}
