// Re-export local/remote auth schemas from @frontmcp/auth
export { localAuthSchema, remoteAuthSchema, loginConfigSchema, authenticateFnSchema } from '@frontmcp/auth/schemas';

export type {
  LocalAuthOptions,
  LocalAuthOptionsInput,
  RemoteAuthOptions,
  RemoteAuthOptionsInput,
  LocalOrRemoteAuthOptions,
  LocalOrRemoteAuthOptionsInput,
} from '@frontmcp/auth';
