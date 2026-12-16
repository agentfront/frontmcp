// What a server with a wag entry loads on startup, kept out of the SDK's startup for every other server
export { redactingLogger } from './wag-log-redaction';
export { WagRedeemer } from './wag-redeemer';
export {
  createWagRegistryProviders,
  wagRegistryContextExtension,
  wagRegistryElicitationCheck,
} from './wag-registry.context';
export {
  announceWagSupport,
  bindStaticWagEntries,
  checkStaticIdsNotStored,
  checkWagRegistrySecret,
  checkWagRegistryTenantSetup,
  checkWagTenantSetup,
  prepareWagRegistryStore,
  prepareWagReplayStore,
  resealWagRegistry,
  wagEntriesOf,
  wagRegistryPreviousSecrets,
  wagRegistryTenantReadsBack,
  WagStartupError,
  wagTenantClaimFor,
} from './wag-startup';
