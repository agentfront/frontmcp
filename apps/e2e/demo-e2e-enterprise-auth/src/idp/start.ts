/**
 * Starts the test identity provider in a process of its own:
 *   IDP_CONFIG='{"clients":[...],"people":[...],"rules":[...]}' PORT=0 npx tsx apps/e2e/demo-e2e-enterprise-auth/src/idp/start.ts
 * It prints `identity provider ready at <issuer>`. Tests steer it with POST <issuer>/test/<method> and a JSON list of
 * arguments, such as `/test/fault` with `["token","slow"]`.
 */
import { IdentityProvider } from './identity-provider';
import type { IdentityProviderOptions } from './idp.types';

const config = JSON.parse(process.env['IDP_CONFIG'] ?? '{"clients":[],"people":[]}') as IdentityProviderOptions;
const port = Number(process.env['PORT'] ?? 0);

IdentityProvider.start({ port, ...config, remoteControl: true }).then(
  (provider) => console.log(`identity provider ready at ${provider.issuer}`),
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
