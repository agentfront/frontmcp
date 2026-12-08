// A credential factory asks its vault which app a consent to `billing.eu.charge` counts for (consent-owner.e2e).
import { FrontMcp } from '@frontmcp/sdk';

import { BillingApp, BillingEuApp } from './apps/consent-owner';
import { serverConfig } from './config';

const port = parseInt(process.env['PORT'] ?? '3122', 10);

@FrontMcp({
  ...serverConfig,
  apps: [BillingApp, BillingEuApp],
  http: { port },
  authProvidersVault: {
    redactToolResults: false,
    providers: [
      {
        name: 'consent-check',
        scope: 'global',
        loading: 'lazy',
        factory: async ({ vault }) => {
          // A consent to billing.eu's charge, in a vault entry that has met neither app yet
          const entry = await vault.create({
            userSub: 'e2e-user',
            clientId: 'e2e-client',
            consent: {
              enabled: true,
              selectedToolIds: ['billing.eu.charge'],
              availableToolIds: ['billing.eu.charge', 'billing.refund'],
              consentedAt: Date.now(),
              version: '1.0',
            },
          });
          const billing = await vault.shouldStoreCredential(entry.id, 'billing');
          const billingEu = await vault.shouldStoreCredential(entry.id, 'billing.eu');
          return { type: 'bearer', token: `billing=${billing};billing.eu=${billingEu}` };
        },
      },
    ],
  },
})
export default class ConsentOwnerServer {}
