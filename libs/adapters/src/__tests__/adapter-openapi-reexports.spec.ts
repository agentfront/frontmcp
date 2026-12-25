import * as adapterOpenapi from '@frontmcp/adapter-openapi';

import * as adapters from '../index';
import * as adaptersOpenapi from '../openapi';

/** The values `@frontmcp/adapters` and `@frontmcp/adapters/openapi` exported while the adapter's code was here. */
const NAMES_BEFORE_THE_SPLIT = [
  'FRONTMCP_EXTENSION_KEY',
  'OpenAPIFetchError',
  'OpenApiRedirectNotFollowedError',
  'OpenApiSpecPoller',
  'OpenApiUpstreamError',
  'applyAdditionalHeaders',
  'buildRequest',
  'checkValue',
  'compileSchemaCheck',
  'createSecurityContextFromAuth',
  'encodeBody',
  'extractSecuritySchemes',
  'forceJwtSecurity',
  'parseResponse',
  'removeSecurityFromOperations',
  'resolveToolSecurity',
  'uncheckedSchemaKeywords',
  'validateSecurityConfiguration',
  'withRequiredDefaults',
];

describe('@frontmcp/adapters re-exports @frontmcp/adapter-openapi', () => {
  it('keeps every name it exported before', () => {
    expect(Object.keys(adapters)).toEqual(expect.arrayContaining(['OpenapiAdapter', ...NAMES_BEFORE_THE_SPLIT]));
    expect(Object.keys(adaptersOpenapi)).toEqual(expect.arrayContaining(['default', ...NAMES_BEFORE_THE_SPLIT]));
  });

  it('has a default export on /openapi only', () => {
    expect(adaptersOpenapi.default).toBe(adapterOpenapi.OpenapiAdapter);
    expect(adapters).not.toHaveProperty('default');
  });

  it.each(Object.keys(adapterOpenapi).filter((name) => name !== 'default'))(
    'gives the same %s through each entry point',
    (name) => {
      const own = (adapterOpenapi as Record<string, unknown>)[name];
      expect((adapters as Record<string, unknown>)[name]).toBe(own);
      expect((adaptersOpenapi as Record<string, unknown>)[name]).toBe(own);
    },
  );

  it('makes an adapter that is an instance of the class of each entry point', () => {
    const adapter = new adapters.OpenapiAdapter({
      name: 'petstore',
      baseUrl: 'https://api.example.com',
      spec: { openapi: '3.0.3', info: { title: 'Pet Store', version: '1.0.0' }, paths: {} },
    });
    expect(adapter).toBeInstanceOf(adapterOpenapi.default);
    expect(adapter).toBeInstanceOf(adaptersOpenapi.default);
  });
});
