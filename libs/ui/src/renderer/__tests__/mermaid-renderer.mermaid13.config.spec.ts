/**
 * @jest-environment jsdom
 */
/**
 * The configuration the mermaid renderer gives Mermaid 13, which removed `look` and renamed the themes: the look
 * of Mermaid 11 is its `classic` theme (`classic-dark` in dark mode), where `default` draws a new indigo look.
 */
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { render, waitFor } from '@testing-library/react';
import React from 'react';

import { MermaidRenderer } from '../mermaid';

const initialize = jest.fn();
const renderDiagram = jest.fn(async () => ({ svg: '<svg data-testid="diagram"></svg>' }));
// Mermaid 13 adds renderSync, which 11 and 12 lack
const renderSync = jest.fn();

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: jest.fn(async () => ({ default: { initialize, render: renderDiagram, renderSync } })),
}));

describe('MermaidRenderer and Mermaid 13', () => {
  beforeEach(() => {
    initialize.mockClear();
    renderDiagram.mockClear();
  });

  it('draws with the classic theme and the dagre layout, and passes no look', async () => {
    render(new MermaidRenderer().render('graph TD\n  A-->B'));

    await waitFor(() => expect(renderDiagram).toHaveBeenCalled());
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ theme: 'classic', layout: 'dagre', securityLevel: 'strict' }),
    );
    expect(initialize.mock.calls[0][0]).not.toHaveProperty('look');
  });

  it('draws with the classic-dark theme in dark mode', async () => {
    render(
      React.createElement(
        ThemeProvider,
        { theme: createTheme({ palette: { mode: 'dark' } }) },
        new MermaidRenderer().render('graph TD\n  A-->B'),
      ),
    );

    await waitFor(() => expect(renderDiagram).toHaveBeenCalled());
    expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ theme: 'classic-dark', layout: 'dagre' }));
    expect(initialize.mock.calls[0][0]).not.toHaveProperty('look');
  });
});
