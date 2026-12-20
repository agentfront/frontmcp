import 'reflect-metadata';

import { type ScopeEntry } from '../../common';
import { mayAccessRun, mayChangeRuntimeEntry, registrantOf, runOwnerOf } from '../job-run-access';
import { type JobRunRecord } from '../store/job-state.interface';

const scope = { authoritiesContextBuilder: undefined, jobs: undefined } as unknown as ScopeEntry;
const ISSUER = 'https://idp.example';

/** The auth info of `nour` signed in at `tenant` (`auth.tenant`), or without one. */
function nourAt(tenant?: string): Record<string, unknown> {
  return { user: { iss: ISSUER, sub: 'nour' }, extra: tenant === undefined ? {} : { tenant } };
}

describe('the owner of a job run with auth.tenant', () => {
  it('is the subject, issuer and tenant of the caller who started it', () => {
    expect(runOwnerOf(nourAt('acme'), undefined)).toEqual({ ownerSub: 'nour', ownerIss: ISSUER, ownerTenant: 'acme' });
  });

  it('stays the subject and issuer alone for a caller without a tenant', () => {
    expect(runOwnerOf(nourAt(), undefined)).toEqual({ ownerSub: 'nour', ownerIss: ISSUER });
  });

  it('lets the same user read and cancel the run only under the tenant that started it', async () => {
    const run = { runId: 'run-1', jobName: 'export', ...runOwnerOf(nourAt('acme'), undefined) } as JobRunRecord;

    await expect(mayAccessRun(scope, run, 'read', nourAt('acme'))).resolves.toBe(true);
    await expect(mayAccessRun(scope, run, 'delete', nourAt('acme'))).resolves.toBe(true);
    await expect(mayAccessRun(scope, run, 'read', nourAt('globex'))).resolves.toBe(false);
    await expect(mayAccessRun(scope, run, 'delete', nourAt('globex'))).resolves.toBe(false);
    await expect(mayAccessRun(scope, run, 'read', nourAt())).resolves.toBe(false);
  });

  it('keeps a run stored without a tenant to callers without one', async () => {
    const run = { runId: 'run-1', jobName: 'export', ownerSub: 'nour', ownerIss: ISSUER } as JobRunRecord;

    await expect(mayAccessRun(scope, run, 'read', nourAt())).resolves.toBe(true);
    await expect(mayAccessRun(scope, run, 'read', nourAt('acme'))).resolves.toBe(false);
  });

  it('lets only the registrant of the same tenant update or remove a runtime entry', async () => {
    const entry = { owner: registrantOf(nourAt('acme'), undefined), permissions: undefined };

    await expect(mayChangeRuntimeEntry(scope, entry, 'update', nourAt('acme'))).resolves.toBe(true);
    await expect(mayChangeRuntimeEntry(scope, entry, 'update', nourAt('globex'))).resolves.toBe(false);
    await expect(mayChangeRuntimeEntry(scope, entry, 'delete', nourAt('globex'))).resolves.toBe(false);
  });
});
