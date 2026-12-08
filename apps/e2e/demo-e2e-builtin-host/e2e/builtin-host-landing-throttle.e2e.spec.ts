// The landing page answers before the caller is verified, and still counts against a per-caller throttle.global.
import * as path from 'node:path';

import { expect, test } from '@frontmcp/testing';

test.describe('the landing page under a per-caller rate limit', () => {
  test.use({
    server: `node ${path.join('apps/e2e/demo-e2e-builtin-host/fixture', 'throttled-server.cjs')}`,
    project: 'demo-e2e-builtin-host',
    publicMode: true,
  });

  test('answers 429 with Retry-After once a browser has opened the page past the limit', async ({ server }) => {
    const open = () => fetch(`${server.info.baseUrl}/`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    const answers: Response[] = [];
    for (let attempt = 0; attempt < 5; attempt++) answers.push(await open());

    const statuses = answers.map((answer) => answer.status);
    expect(statuses.slice(-1)).toEqual([429]);
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(3);
    expect(Number(answers[4].headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
