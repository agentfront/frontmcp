/**
 * The majors the chart and Markdown renderers load from esm.sh when recharts or react-markdown is not installed.
 */
import { runtimeImportWithFallback } from '../common/lazy-import';

import '../charts';
import '../mdx';

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: jest.fn(() => new Promise(() => undefined)),
}));

describe('renderer esm.sh fallbacks', () => {
  it('loads recharts 3', () => {
    expect(runtimeImportWithFallback).toHaveBeenCalledWith(
      'recharts',
      'https://esm.sh/recharts@3?external=react,react-dom',
    );
  });

  it('loads react-markdown 10', () => {
    expect(runtimeImportWithFallback).toHaveBeenCalledWith(
      'react-markdown',
      'https://esm.sh/react-markdown@10?external=react,react-dom',
    );
  });
});
