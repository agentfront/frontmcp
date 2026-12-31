/**
 * @jest-environment jsdom
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: async (specifier: string) => {
    if (specifier === 'dompurify') return jest.requireActual('dompurify');
    throw new Error(`${specifier} is not installed`);
  },
}));

async function show(html: string): Promise<HTMLElement> {
  const { htmlRenderer } = await import('../html');
  const container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => createRoot(container).render(htmlRenderer.render(html)));
  return container.querySelector('.fmcp-html-content') as HTMLElement;
}

describe('what the HTML renderer keeps of an output', () => {
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it('keeps text, tables, links, images and styles of single elements', async () => {
    const html =
      '<p style="color: red; position: relative">Total</p><table><tbody><tr><td>1</td></tr></tbody></table>' +
      '<a href="https://example.com/">Site</a><img src="data:image/svg+xml;base64,PHN2Zy8+" alt="Logo">';
    expect((await show(html)).innerHTML).toBe(html);
  });

  it('leaves out style elements and frames, and keeps what a form holds', async () => {
    const shown = await show(
      '<div>Text</div><style>p { color: red }</style><iframe src="https://example.com/"></iframe><form><b>Name</b></form>',
    );
    expect(shown.innerHTML).toBe('<div>Text</div><b>Name</b>');
  });

  it('leaves out the attributes of tool buttons and of elements that act on others', async () => {
    const shown = await show(
      '<button data-tool-call="refresh" data-tool-args="{}" form="search" popovertarget="menu" title="Refresh">Go</button><label for="search">Find</label>',
    );
    expect(shown.innerHTML).toBe('<button title="Refresh">Go</button><label>Find</label>');
  });

  it('leaves out a fixed position and keeps the other declarations', async () => {
    const shown = await show('<div style="color: red; position: fixed">Text</div>');
    expect(shown.querySelector('div')?.getAttribute('style')).toBe('color: red');
  });

  it('draws nothing of an output outside its box, and lets what is wider scroll', async () => {
    const box = await show('<div style="position: absolute; inset: 0">Text</div>');
    expect(getComputedStyle(box).overflow).toBe('auto');
    const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText));
    expect(rules.join('\n')).toMatch(/FrontMcpHtml-root \{[^}]*contain: paint/);
  });

  it("does not change the app's own DOMPurify", async () => {
    await show('<p>Text</p>');
    const { default: DOMPurify } = await import('dompurify');
    expect(DOMPurify.sanitize('<p style="position: fixed">Text</p>')).toContain('fixed');
  });
});
