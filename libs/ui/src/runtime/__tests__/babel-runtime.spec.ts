/**
 * The JSX of the React renderer goes through Babel 8 from esm.sh (cdnjs as the fallback), with the classic React
 * runtime: Babel 8 defaults to the automatic one, whose `import` of react/jsx-runtime a function body cannot hold.
 */
import { BABEL_STANDALONE_CDN, BABEL_STANDALONE_FALLBACK_CDN, resetBabelState, transpileJsx } from '../babel-runtime';

describe('transpileJsx', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)['Babel'];
    resetBabelState();
  });

  it('asks Babel for the classic React runtime', async () => {
    const transform = jest.fn(() => ({ code: 'React.createElement("div", null)' }));
    (globalThis as Record<string, unknown>)['Babel'] = { transform };

    await expect(transpileJsx('<div />')).resolves.toBe('React.createElement("div", null)');
    expect(transform).toHaveBeenCalledWith('<div />', {
      presets: [['react', { runtime: 'classic' }]],
      filename: 'component.jsx',
    });
  });

  it('loads Babel 8', () => {
    expect(BABEL_STANDALONE_CDN).toBe('https://esm.sh/@babel/standalone@8');
    expect(BABEL_STANDALONE_FALLBACK_CDN).toBe(
      'https://cdnjs.cloudflare.com/ajax/libs/babel-standalone/8.1.7/babel.min.js',
    );
  });
});
