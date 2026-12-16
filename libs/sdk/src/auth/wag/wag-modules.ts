// What a server with a wag entry loads on startup, kept out of the SDK's startup for every other server
export { redactingLogger } from './wag-log-redaction';
export { WagRedeemer } from './wag-redeemer';
export {
  announceWagSupport,
  bindStaticWagEntries,
  checkWagTenantSetup,
  prepareWagReplayStore,
  wagEntriesOf,
  wagTenantClaimFor,
} from './wag-startup';
