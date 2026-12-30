import * as fs from 'node:fs';

import { createDevWatcher } from '../watcher';

jest.mock('node:fs', () => ({ ...jest.requireActual('node:fs'), watch: jest.fn() }));

const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), reloadEvent: jest.fn() };

describe('createDevWatcher', () => {
  it.each([
    ['src/tool.mts', true],
    ['src/tool.cts', true],
    ['src/tool.ts', true],
    ['README.md', false],
    ['node_modules/a/index.mts', false],
  ])('after a change of %s, reloads: %s', async (file, reloads) => {
    let changed: (event: string, name: string) => void = () => undefined;
    (fs.watch as unknown as jest.Mock).mockImplementation((_dir, _options, listener) => {
      changed = listener;
      return { on: jest.fn(), close: jest.fn() };
    });
    const onChange = jest.fn();
    const watcher = createDevWatcher({ rootDir: '/proj', debounceMs: 1, log: log as never, onChange });
    watcher.start();
    changed('change', file);
    await new Promise((resolve) => setTimeout(resolve, 20));
    watcher.stop();

    expect(onChange).toHaveBeenCalledTimes(reloads ? 1 : 0);
  });
});
