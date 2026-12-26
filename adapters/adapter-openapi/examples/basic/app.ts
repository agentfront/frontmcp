import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App } from '@frontmcp/sdk';

/** The document of the API, which `url` can also read from where the API serves it. */
const ORDERS_DOCUMENT = {
  openapi: '3.0.3',
  info: { title: 'Orders', version: '1.0.0' },
  components: { securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' } } },
  security: [{ ApiKey: [] }],
  paths: {
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order by its id',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'The order',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { id: { type: 'string' }, status: { type: 'string' }, readBy: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
  },
};

/** The app for the API at `baseUrl`, which takes `apiKey`. The model sees neither. */
export function ordersApp(baseUrl: string, apiKey: string | undefined) {
  if (!apiKey) throw new Error('Set ORDERS_API_KEY to the key of the orders API');

  @App({
    id: 'orders',
    name: 'Orders',
    adapters: [
      OpenapiAdapter.init({
        name: 'orders',
        spec: ORDERS_DOCUMENT,
        baseUrl,
        // One key for every caller, so the API is told who asks. The caller comes from the request.
        staticAuth: { apiKey },
        headersMapper: ({ authInfo }, headers) => {
          if (authInfo.user?.sub) headers.set('x-user-id', authInfo.user.sub);
          return headers;
        },
      }),
    ],
  })
  class OrdersApp {}
  return OrdersApp;
}
