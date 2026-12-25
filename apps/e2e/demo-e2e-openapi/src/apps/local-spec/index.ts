import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App } from '@frontmcp/sdk';

// The spec is a file on disk: a path relative to the working directory, an absolute path or a file: URL.
// No loadOptions: external $refs stay unresolved under the default refResolution, and the adapter says so.
const specUrl = process.env['OPENAPI_SPEC_URL'] ?? './openapi.json';
const apiBaseUrl = process.env['OPENAPI_BASE_URL'] ?? 'http://127.0.0.1:9';

@App({
  name: 'Local Spec',
  description: 'An OpenAPI adapter that reads its spec from a local file',
  adapters: [OpenapiAdapter.init({ name: 'local-spec', url: specUrl, baseUrl: apiBaseUrl })],
})
export class LocalSpecApp {}
