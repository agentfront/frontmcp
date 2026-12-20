/**
 * @jest-environment jsdom
 */
/**
 * The configuration the mermaid renderer gives Mermaid: the look of Mermaid 11 (classic, laid out with dagre) on
 * Mermaid 12, which defaults to ELK and a new look, and the major the esm.sh fallback loads.
 */
import { render, waitFor } from '@testing-library/react';

import { runtimeImportWithFallback } from '../common/lazy-import';
import { MermaidRenderer } from '../mermaid';

const initialize = jest.fn();
const renderDiagram = jest.fn(async () => ({ svg: '<svg data-testid="diagram"></svg>' }));

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: jest.fn(async () => ({ default: { initialize, render: renderDiagram } })),
}));

describe('MermaidRenderer and Mermaid 12', () => {
  it('renders in the classic look with the dagre layout', async () => {
    render(new MermaidRenderer().render('graph TD\n  A-->B'));

    await waitFor(() => expect(renderDiagram).toHaveBeenCalled());
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ theme: 'default', look: 'classic', layout: 'dagre', securityLevel: 'strict' }),
    );
  });

  it('loads Mermaid 12 from esm.sh when the package is not installed', () => {
    expect(runtimeImportWithFallback).toHaveBeenCalledWith('mermaid', 'https://esm.sh/mermaid@12');
  });
});
