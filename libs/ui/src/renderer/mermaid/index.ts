import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { styled } from '@mui/material/styles';
import React, { useEffect, useId, useRef, useState } from 'react';

import { createLazyImport, esmShUrl, runtimeImportWithFallback } from '../common/lazy-import';
import { useRendererTheme, type RendererThemeValues } from '../common/use-renderer-theme';
import type { ContentRenderer, RenderOptions } from '../types';

// ============================================
// Detection
// ============================================

const MERMAID_PATTERN =
  /^\s*(?:graph|sequenceDiagram|classDiagram|stateDiagram|flowchart|erDiagram|gantt|pie|journey|gitGraph)\b/;

export function isMermaid(content: string): boolean {
  return MERMAID_PATTERN.test(content.trim());
}

// ============================================
// Lazy Import
// ============================================

interface MermaidModule {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, definition: string) => Promise<{ svg: string }>;
  /** Mermaid 13 and later only: 11 and 12 render through `render` alone. */
  renderSync?: unknown;
}

const lazyMermaid = createLazyImport<MermaidModule>('mermaid', async () => {
  const mod = await runtimeImportWithFallback('mermaid', esmShUrl('mermaid@12'));
  const mermaid = (mod['default'] ?? mod) as unknown as MermaidModule;
  return mermaid;
});

// ============================================
// Styled Components
// ============================================

const MermaidRoot = styled(Box, {
  name: 'FrontMcpMermaid',
  slot: 'Root',
})(({ theme }) => ({
  width: '100%',
  display: 'flex',
  justifyContent: 'center',
  padding: theme.spacing(2),
  '& svg': {
    maxWidth: '100%',
    height: 'auto',
  },
}));

// ============================================
// Theme Mapping
// ============================================

/**
 * Mermaid 13 removed the `look` option and renamed the themes: the look of Mermaid 11 is its `classic` and
 * `classic-dark` themes (12's `default` and `dark`), while `default` and `dark` draw a new indigo look.
 */
function isMermaid13OrLater(mermaid: MermaidModule): boolean {
  return typeof mermaid.renderSync === 'function';
}

function getMermaidTheme(tv: RendererThemeValues, mermaid: MermaidModule): string {
  const dark = tv.mode === 'dark';
  if (isMermaid13OrLater(mermaid)) {
    return dark ? 'classic-dark' : 'classic';
  }
  return dark ? 'dark' : 'default';
}

/** The look of Mermaid 11 (classic, laid out with dagre) on every supported major. */
function getMermaidLookConfig(mermaid: MermaidModule): Record<string, string> {
  // Mermaid 13 has no `look` (it warns when given one): its classic themes carry the look
  if (isMermaid13OrLater(mermaid)) {
    return { layout: 'dagre' };
  }
  // Mermaid 12 lays diagrams out with ELK in a new look by default: keep the look of 11
  return { look: 'classic', layout: 'dagre' };
}

function getMermaidThemeVariables(tv: RendererThemeValues): Record<string, string> {
  return {
    primaryColor: tv.primary,
    secondaryColor: tv.secondary,
    tertiaryColor: tv.info,
    primaryTextColor: tv.textPrimary,
    secondaryTextColor: tv.textSecondary,
    lineColor: tv.divider,
    fontFamily: tv.fontFamily,
    fontSize: `${tv.fontSize}px`,
  };
}

// ============================================
// Component
// ============================================

interface MermaidViewProps {
  definition: string;
  className?: string;
}

function MermaidView({ definition, className }: MermaidViewProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const themeValues = useRendererTheme();
  const uniqueId = useId().replace(/:/g, '-');

  useEffect(() => {
    let cancelled = false;

    async function renderDiagram(): Promise<void> {
      try {
        const mermaid = lazyMermaid.get() ?? (await lazyMermaid.load());

        mermaid.initialize({
          startOnLoad: false,
          theme: getMermaidTheme(themeValues, mermaid),
          themeVariables: getMermaidThemeVariables(themeValues),
          securityLevel: 'strict',
          ...getMermaidLookConfig(mermaid),
        });

        const result = await mermaid.render(`mermaid-${uniqueId}`, definition);
        if (!cancelled) {
          setSvg(result.svg);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setSvg(null);
        }
      }
    }

    renderDiagram();
    return () => {
      cancelled = true;
    };
  }, [definition, themeValues, uniqueId]);

  if (error) {
    return React.createElement(
      Box,
      { className },
      React.createElement(Alert, { severity: 'error', sx: { mb: 1 } }, `Mermaid parse error: ${error}`),
      React.createElement(
        'pre',
        { style: { fontFamily: 'monospace', whiteSpace: 'pre-wrap', fontSize: '0.85em' } },
        definition,
      ),
    );
  }

  if (!svg) {
    return React.createElement(
      MermaidRoot,
      { className },
      React.createElement(Box, { sx: { color: 'text.secondary' } }, 'Rendering diagram...'),
    );
  }

  return React.createElement(MermaidRoot, {
    ref: containerRef,
    className,
    dangerouslySetInnerHTML: { __html: svg },
  });
}

// Eagerly start loading mermaid
lazyMermaid.load().catch(() => {
  /* optional dep */
});

// ============================================
// Renderer
// ============================================

export class MermaidRenderer implements ContentRenderer {
  readonly type = 'mermaid';
  readonly priority = 50;

  canHandle(content: string): boolean {
    return isMermaid(content);
  }

  render(content: string, options?: RenderOptions): React.ReactElement {
    return React.createElement(MermaidView, {
      definition: content.trim(),
      className: options?.className ?? 'fmcp-mermaid-content',
    });
  }
}

export const mermaidRenderer = new MermaidRenderer();
