import { readFileSync } from 'fs';
import * as path from 'path';

import { SECURITY_GUIDANCE, securitySuiteFiles } from '../security-suite';

const e2eCopy = path.resolve(__dirname, '../../../../../../apps/e2e/demo-e2e-security-suite');

describe('the generated security suite (#1640)', () => {
  it('is what apps/e2e/demo-e2e-security-suite runs, so the e2e run checks the files create writes', () => {
    for (const [file, content] of Object.entries(securitySuiteFiles())) {
      expect(readFileSync(path.join(e2eCopy, file), 'utf8')).toBe(content);
    }
  });

  it('checks caller isolation, tokens, hidden tools and secrets in logs', () => {
    const spec = securitySuiteFiles()['e2e/security/security.e2e.spec.ts'];

    for (const rule of ['memory', 'cached answer', 'expired token', 'another issuer', 'another audience']) {
      expect(spec).toContain(rule);
    }
    expect(spec).toContain('internal tool by name');
    expect(spec).toContain('bearer token to the logs');
  });

  it('points agents at the security skill and the suite', () => {
    expect(SECURITY_GUIDANCE).toContain('frontmcp-security-review');
    expect(SECURITY_GUIDANCE).toContain('e2e/security/');
  });
});
