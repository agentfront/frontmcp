// Re-export local/remote auth schemas from @frontmcp/auth
export {
  localAuthSchema,
  remoteAuthSchema,
  loginConfigSchema,
  authenticateFnSchema,
  orchestratedLocalSchema,
  orchestratedRemoteSchema,
} from '@frontmcp/auth/schemas';

export type {
  LocalAuthOptions,
  LocalAuthOptionsInput,
  RemoteAuthOptions,
  RemoteAuthOptionsInput,
  LocalOrRemoteAuthOptions,
  LocalOrRemoteAuthOptionsInput,
  OrchestratedLocalOptions,
  OrchestratedLocalOptionsInput,
  OrchestratedRemoteOptions,
  OrchestratedRemoteOptionsInput,
  OrchestratedAuthOptions,
  OrchestratedAuthOptionsInput,
} from '@frontmcp/auth';
