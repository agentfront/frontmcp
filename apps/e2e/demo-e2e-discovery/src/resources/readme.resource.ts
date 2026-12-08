import { Resource, ResourceContext } from '@frontmcp/sdk';

@Resource({ name: 'readme', uri: 'docs://readme', mimeType: 'text/plain' })
export default class ReadmeResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'Every file in src/tools is a tool.' }] };
  }
}
