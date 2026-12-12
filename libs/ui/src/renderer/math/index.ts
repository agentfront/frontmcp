import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { styled } from '@mui/material/styles';
import React, { useEffect, useMemo } from 'react';

import { injectStylesheet } from '../common/inject-stylesheet';
import { createLazyImport, esmShUrl, runtimeImportWithFallback } from '../common/lazy-import';
import { useLazyModule } from '../common/use-lazy-module';
import type { ContentRenderer, RenderOptions } from '../types';
import { findMathSpans, hasEscapedPair } from './math-spans';

// ============================================
// Constants
// ============================================

/** The KaTeX esm.sh loads when the package is not installed. */
const KATEX_CDN_VERSION = '0.19.1';
const KATEX_CSS_ID = 'fmcp-katex-css';

// ============================================
// Detection
// ============================================

const MATH_DISPLAY = /\$\$(?:[^$]|\$(?!\$))+\$\$/s;
const MATH_INLINE = /\$[^$\n]+?\$/;
const MATH_BEGIN = /\\begin\{(?:equation|align|gather|matrix|pmatrix|bmatrix|cases)\}/;

export function isMath(content: string): boolean {
  const trimmed = content.trim();
  return (
    MATH_DISPLAY.test(trimmed) ||
    MATH_INLINE.test(trimmed) ||
    hasEscapedPair(trimmed, '[', ']') ||
    hasEscapedPair(trimmed, '(', ')') ||
    MATH_BEGIN.test(trimmed)
  );
}

// ============================================
// Lazy Imports
// ============================================

interface KaTeXModule {
  default?: { renderToString: (tex: string, opts?: Record<string, unknown>) => string; version?: string };
  renderToString?: (tex: string, opts?: Record<string, unknown>) => string;
  version?: string;
}

const lazyKatex = createLazyImport<KaTeXModule>('katex', async () => {
  const mod = await runtimeImportWithFallback('katex', esmShUrl(`katex@${KATEX_CDN_VERSION}`));
  return mod as unknown as KaTeXModule;
});

/** The stylesheet of the KaTeX that renders: its class names change between releases (0.18 prefixed them). */
function katexStylesheetUrl(mod: KaTeXModule): string {
  const version = mod.default?.version ?? mod.version ?? KATEX_CDN_VERSION;
  return `https://esm.sh/katex@${version}/dist/katex.min.css`;
}

// ============================================
// Styled Components
// ============================================

const MathRoot = styled(Box, {
  name: 'FrontMcpMath',
  slot: 'Root',
})(({ theme }) => ({
  color: theme.palette.text.primary,
  '& .katex-display': {
    margin: theme.spacing(2, 0),
    textAlign: 'center',
  },
}));

const MathDisplay = styled(Box, {
  name: 'FrontMcpMath',
  slot: 'Display',
})(({ theme }) => ({
  display: 'block',
  textAlign: 'center',
  margin: theme.spacing(2, 0),
  fontSize: '1.2em',
  overflow: 'auto',
}));

const MathInline = styled('span', {
  name: 'FrontMcpMath',
  slot: 'Inline',
})({
  display: 'inline',
});

// ============================================
// Parsing
// ============================================

interface MathSegment {
  type: 'text' | 'display' | 'inline';
  content: string;
}

function parseMathContent(source: string): MathSegment[] {
  const segments: MathSegment[] = [];
  let lastIndex = 0;

  for (const span of findMathSpans(source)) {
    if (span.start > lastIndex) {
      segments.push({ type: 'text', content: source.slice(lastIndex, span.start) });
    }

    const raw = source.slice(span.start, span.end);
    if (raw.startsWith('$$')) {
      segments.push({ type: 'display', content: raw.slice(2, -2).trim() });
    } else if (raw.startsWith('\\[')) {
      segments.push({ type: 'display', content: raw.slice(2, -2).trim() });
    } else if (raw.startsWith('\\begin')) {
      segments.push({ type: 'display', content: raw });
    } else if (raw.startsWith('\\(')) {
      segments.push({ type: 'inline', content: raw.slice(2, -2).trim() });
    } else if (raw.startsWith('$')) {
      segments.push({ type: 'inline', content: raw.slice(1, -1).trim() });
    }

    lastIndex = span.end;
  }

  if (lastIndex < source.length) {
    segments.push({ type: 'text', content: source.slice(lastIndex) });
  }

  return segments;
}

// ============================================
// Component
// ============================================

interface MathViewProps {
  content: string;
  className?: string;
}

function MathView({ content, className }: MathViewProps): React.ReactElement {
  const katexMod = useLazyModule(lazyKatex);

  useEffect(() => {
    if (katexMod) injectStylesheet(katexStylesheetUrl(katexMod), KATEX_CSS_ID);
  }, [katexMod]);

  const segments = useMemo(() => parseMathContent(content), [content]);

  const renderToString = katexMod?.default?.renderToString ?? katexMod?.renderToString;

  if (!renderToString) {
    // KaTeX not loaded — show raw source in styled container
    return React.createElement(
      MathRoot,
      { className },
      React.createElement('pre', { style: { fontFamily: 'monospace', whiteSpace: 'pre-wrap' } }, content),
    );
  }

  const elements = segments.map((seg, i) => {
    if (seg.type === 'text') {
      return React.createElement('span', { key: i }, seg.content);
    }

    try {
      const html = renderToString(seg.content, {
        displayMode: seg.type === 'display',
        throwOnError: false,
      });

      if (seg.type === 'display') {
        return React.createElement(MathDisplay, {
          key: i,
          dangerouslySetInnerHTML: { __html: html },
        });
      }
      return React.createElement(MathInline, {
        key: i,
        dangerouslySetInnerHTML: { __html: html },
      });
    } catch (err) {
      return React.createElement(
        Alert,
        { key: i, severity: 'error', sx: { my: 1 } },
        `LaTeX error: ${err instanceof Error ? err.message : String(err)}\nSource: ${seg.content}`,
      );
    }
  });

  return React.createElement(MathRoot, { className }, ...elements);
}

// Eagerly start loading KaTeX
lazyKatex.load().catch(() => {
  /* optional dep */
});

// ============================================
// Renderer
// ============================================

export class MathRenderer implements ContentRenderer {
  readonly type = 'math';
  readonly priority = 40;

  canHandle(content: string): boolean {
    return isMath(content);
  }

  render(content: string, options?: RenderOptions): React.ReactElement {
    return React.createElement(MathView, {
      content,
      className: options?.className ?? 'fmcp-math-content',
    });
  }
}

export const mathRenderer = new MathRenderer();
