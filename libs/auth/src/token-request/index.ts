export {
  CLIENT_ASSERTION_JWT_TYPE,
  ClientAssertionKey,
  SENT_CLIENT_ASSERTION_LIFETIME_SECONDS,
  type TokenEndpointAuthMetadata,
} from './client-assertion-key';
export {
  authenticateTokenRequest,
  takesSecretInBody,
  type TokenRequestClient,
  type TokenRequestServer,
} from './token-request-auth';
