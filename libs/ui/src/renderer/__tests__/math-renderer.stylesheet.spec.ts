/**
 * @jest-environment jsdom
 */
/**
 * The KaTeX stylesheet the math renderer adds is the one of the KaTeX that renders: 0.18 prefixed its class names
 * (`base` became `katex-base`), so another release's stylesheet leaves the math unstyled.
 */
import { render, waitFor } from '@testing-library/react';

import { runtimeImportWithFallback } from '../common/lazy-import';
import { MathRenderer } from '../math';

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: jest.fn(async () => ({
    default: { version: '0.19.1', renderToString: (tex: string) => `<span class="katex">${tex}</span>` },
  })),
}));

describe('MathRenderer stylesheet', () => {
  it('adds the stylesheet of the KaTeX version that loaded', async () => {
    render(new MathRenderer().render('$$E = mc^2$$'));

    await waitFor(() => expect(document.getElementById('fmcp-katex-css')).not.toBeNull());
    expect(document.getElementById('fmcp-katex-css')?.getAttribute('href')).toBe(
      'https://esm.sh/katex@0.19.1/dist/katex.min.css',
    );
  });

  it('loads KaTeX 0.19 from esm.sh when the package is not installed', () => {
    expect(runtimeImportWithFallback).toHaveBeenCalledWith('katex', 'https://esm.sh/katex@0.19.1');
  });
});
