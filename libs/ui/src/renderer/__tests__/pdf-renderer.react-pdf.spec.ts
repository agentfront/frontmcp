/**
 * The PDF renderer with react-pdf loaded: the props it gives Document and Page, and the
 * react-pdf major the esm.sh fallback loads.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PdfRenderer, reactPdfCdnPackage } from '../pdf';

const documentProps: Array<Record<string, unknown>> = [];
const pageProps: Array<Record<string, unknown>> = [];

jest.mock('../common/use-lazy-module', () => ({
  useLazyModule: () => ({
    Document: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
      documentProps.push(props);
      return React.createElement('div', { className: 'fake-document' }, props.children);
    },
    Page: (props: Record<string, unknown>) => {
      pageProps.push(props);
      return React.createElement('div', { className: 'fake-page' });
    },
  }),
}));

describe('PdfRenderer with react-pdf', () => {
  beforeEach(() => {
    documentProps.length = 0;
    pageProps.length = 0;
  });

  it('keeps loading and errors inside the viewer: Document does not suspend (react-pdf 11)', () => {
    const html = renderToStaticMarkup(new PdfRenderer().render('data:application/pdf;base64,JVBERi0='));

    expect(html).toContain('fake-page');
    expect(documentProps).toHaveLength(1);
    expect(documentProps[0]).toMatchObject({ file: 'data:application/pdf;base64,JVBERi0=', suspense: false });
    expect(typeof documentProps[0]['onLoadSuccess']).toBe('function');
  });

  it('renders the first page at 100% without text or annotation layers', () => {
    renderToStaticMarkup(new PdfRenderer().render('JVBERi0xLjQK'));

    expect(pageProps[0]).toMatchObject({
      pageNumber: 1,
      scale: 1,
      renderTextLayer: false,
      renderAnnotationLayer: false,
    });
  });
});

describe('reactPdfCdnPackage', () => {
  it('loads react-pdf 11, which needs React 19, for React 19 and later', () => {
    expect(reactPdfCdnPackage('19.3.1')).toBe('react-pdf@11');
    expect(reactPdfCdnPackage('20.0.0')).toBe('react-pdf@11');
  });

  it('keeps react-pdf 9 for React 18', () => {
    expect(reactPdfCdnPackage('18.3.1')).toBe('react-pdf@9');
  });

  it('follows the React the renderer runs with', () => {
    expect(reactPdfCdnPackage()).toBe(Number.parseInt(React.version, 10) >= 19 ? 'react-pdf@11' : 'react-pdf@9');
  });
});
