import { tmpdir } from 'os';
import * as path from 'path';

import { mkdtemp, rm } from '../../fs';
import { FileSystemStorageAdapter } from '../adapters/filesystem';

jest.mock('../../fs', () => {
  const fs = jest.requireActual('../../fs');
  return {
    ...fs,
    link: () => Promise.reject(Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })),
    // A network drive: the new file is there before its content
    writeFile: async (file: string, content: string, options: { flag?: string }) => {
      if (options.flag !== 'wx') return fs.writeFile(file, content, options);
      await fs.writeFile(file, '', options);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await fs.writeFile(file, content);
    },
  };
});

it('lets one adapter set a new key with ifNotExists on a volume without hard links', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'no-links-'));
  const claimers = [0, 1, 2].map(() => new FileSystemStorageAdapter({ baseDir: folder }));
  try {
    const won = await Promise.all(
      claimers.map(async (claimer, index) => {
        await claimer.connect();
        await claimer.set('claim', `claimer-${index}`, { ifNotExists: true });
        return (await claimer.get('claim')) === `claimer-${index}`;
      }),
    );
    expect(won.filter(Boolean)).toHaveLength(1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
