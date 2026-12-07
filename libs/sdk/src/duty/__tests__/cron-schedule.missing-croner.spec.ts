// croner is an optional peer of @frontmcp/sdk (#1646): a cron schedule without it names the package to install.
import { MissingPackageError } from '../../errors/sdk.errors';
import { loadCronSchedule } from '../cron-schedule';

jest.mock('croner', () => {
  throw Object.assign(new Error("Cannot find module 'croner'"), { code: 'MODULE_NOT_FOUND' });
});

describe('a cron schedule without croner installed', () => {
  it('names croner and how to install it', async () => {
    await expect(loadCronSchedule({ expression: '0 9 * * *', timezone: 'UTC' })).rejects.toThrow(
      new MissingPackageError('croner', 'A cron schedule'),
    );
  });
});
