import * as root from '../index';
import * as schemas from '../schemas';

// What a public-mode HTTP server reads from @frontmcp/auth while it starts and serves requests (#948)
const PUBLIC_SERVER_NAMES = [
  'CREDENTIALS_ACCESSOR',
  'SECURE_STORE_ACCESSOR',
  'JWT_BEARER_GRANT_TYPE',
  'JwksService',
  'extractBearerToken',
  'buildUnauthorizedHeader',
  'anonymousCallerClaims',
  'isAnonymousSubject',
  'tenantOf',
] as const;

describe('@frontmcp/auth/schemas', () => {
  it.each(PUBLIC_SERVER_NAMES)('has %s, the same value the root entry exports', (name) => {
    expect(schemas[name]).toBeDefined();
    expect(schemas[name]).toBe(root[name]);
  });

  it('has the subject identifier claim name, and leaves out the helpers only flows that sign tokens read', () => {
    expect(schemas.SUBJECT_ID_CLAIM).toBe(root.SUBJECT_ID_CLAIM);
    expect(root.subjectIdIssuerOf).toBeDefined();
    expect('subjectIdIssuerOf' in schemas).toBe(false);
  });
});
