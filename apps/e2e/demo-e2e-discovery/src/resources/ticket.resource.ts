import { ResourceContext, ResourceTemplate } from '@frontmcp/sdk';

@ResourceTemplate({ name: 'ticket', uriTemplate: 'tickets://{id}', mimeType: 'text/plain' })
export default class TicketResource extends ResourceContext<{ id: string }> {
  async execute(uri: string, params: { id: string }) {
    return { contents: [{ uri, text: `Ticket ${params.id}` }] };
  }
}
