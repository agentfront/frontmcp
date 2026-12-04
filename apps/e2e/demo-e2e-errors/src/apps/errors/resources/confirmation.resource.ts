import { ElicitationDisabledError, Resource, ResourceContext } from '@frontmcp/sdk';

/** Needs the client's confirmation, which this server cannot ask for: elicitation is off. */
@Resource({
  uri: 'errors://confirmation',
  name: 'Confirmation',
  description: 'Needs a confirmation the server cannot ask for',
  mimeType: 'text/plain',
})
export default class ConfirmationResource extends ResourceContext {
  async execute(): Promise<never> {
    throw new ElicitationDisabledError();
  }
}
