/**
 * The Mermaid page loads Mermaid 12 from esm.sh and keeps the look of Mermaid 11: classic, laid out with dagre,
 * where 12 defaults to ELK and a new look.
 */
import { buildMermaidHtml } from '../content-renderers';

/** Run the page's module script against a fake Mermaid and return the options it initialized Mermaid with. */
function initializeOptions(): { from: string; options: unknown } {
  const script = /<script type="module">([\s\S]*?)<\/script>/.exec(buildMermaidHtml('graph TD; A-->B'))?.[1] ?? '';
  const from = /^import mermaid from '([^']+)';$/m.exec(script)?.[1] ?? '';
  let options: unknown;
  new Function('mermaid', script.replace(/^import .*$/m, ''))({ initialize: (value: unknown) => (options = value) });
  return { from, options };
}

describe('buildMermaidHtml', () => {
  it('loads Mermaid 12 from esm.sh', () => {
    expect(initializeOptions().from).toBe('https://esm.sh/mermaid@12/dist/mermaid.esm.min.mjs');
  });

  it('initializes Mermaid in the classic look with the dagre layout', () => {
    expect(initializeOptions().options).toEqual({
      startOnLoad: true,
      theme: 'default',
      look: 'classic',
      layout: 'dagre',
    });
  });
});
