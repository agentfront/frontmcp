import { SkilledOpenApiPlugin } from '@frontmcp/plugin-skilled-openapi';
import { App } from '@frontmcp/sdk';

/** The API as a bundle: one service, its credential by name, two operations, and the skill that explains them. */
function billingBundle(baseUrl: string) {
  return {
    schemaVersion: 1,
    bundleId: 'billing',
    version: '1.0.0',
    generatedAt: '2026-12-01T00:00:00.000Z',
    sourceDigest: '0'.repeat(64),
    services: [{ id: 'billing', baseUrl }],
    authBindings: { billing: { kind: 'bearer', vaultRef: 'billing-token' } },
    skills: [
      {
        id: 'billing',
        name: 'billing',
        description: 'List the plans and look up an invoice.',
        instructions: '# Billing\n\nUse `listPlans` for the plans, and `getInvoice` for one invoice by its id.',
        operationIds: ['listPlans', 'getInvoice'],
      },
    ],
    operations: {
      listPlans: {
        operationId: 'listPlans',
        serviceId: 'billing',
        httpMethod: 'GET',
        pathTemplate: '/plans',
        summary: 'List the plans',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { plans: { type: 'array', items: { type: 'string' } } } },
        mapper: [],
        authBindingRef: 'billing',
        public: true, // for every caller
      },
      getInvoice: {
        operationId: 'getInvoice',
        serviceId: 'billing',
        httpMethod: 'GET',
        pathTemplate: '/invoices/{id}',
        summary: 'Get an invoice',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        outputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } } },
        mapper: [{ inputKey: 'id', type: 'path', key: 'id', required: true }],
        authBindingRef: 'billing',
        requiredAuthorities: { roles: { any: ['billing'] } }, // read from the caller of the request
      },
    },
  };
}

/** The app for the API at `baseUrl`, which takes `token`. The model sees neither. */
export function billingApp(baseUrl: string, token: string | undefined) {
  if (!token) throw new Error('Set BILLING_API_TOKEN to the token of the billing API');

  @App({
    id: 'billing',
    name: 'Billing',
    plugins: [
      SkilledOpenApiPlugin.init({
        // The bundle is part of this code. One from a file, a package or a URL needs `trustedKeys` and a signature.
        source: { type: 'inline', content: billingBundle(baseUrl) },
        requireSignature: false,
        credentials: { 'billing-token': token },
        unprotectedOps: 'deny', // an operation runs with a rule, or with `public: true`
        // Only because this example's API is on 127.0.0.1. Leave both out for an API on the internet.
        outbound: { allowHttp: true, allowPrivateNetworks: true },
      }),
    ],
  })
  class BillingApp {}
  return BillingApp;
}
