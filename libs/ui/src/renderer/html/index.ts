import Box from '@mui/material/Box';
import { styled } from '@mui/material/styles';
import React, { useEffect, useMemo, useState } from 'react';

import { sanitizeStyleAttribute } from '@frontmcp/uipack/shell';

import { esmShUrl, runtimeImportWithFallback } from '../common/lazy-import';
import { FORBIDDEN_OUTPUT_ATTRIBUTES, FORBIDDEN_OUTPUT_TAGS, OUTPUT_BOX_STYLES } from '../common/output-policy';
import type { ContentRenderer, RenderOptions } from '../types';

// ============================================
// Styled Components
// ============================================

const HtmlRoot = styled(Box, {
  name: 'FrontMcpHtml',
  slot: 'Root',
})(({ theme }) => ({
  ...OUTPUT_BOX_STYLES,
  '& a': { color: theme.palette.primary.main },
  '& table': { borderCollapse: 'collapse', width: '100%' },
  '& th, & td': { border: `1px solid ${theme.palette.divider}`, padding: theme.spacing(1) },
  '& pre': {
    backgroundColor: theme.palette.mode === 'dark' ? theme.palette.grey[900] : theme.palette.grey[100],
    padding: theme.spacing(1.5),
    borderRadius: theme.shape.borderRadius,
    overflow: 'auto',
  },
}));

// ============================================
// DOMPurify lazy loader
// ============================================

interface AttributeEvent {
  attrName: string;
  attrValue: string;
}

interface DOMPurifyInstance {
  sanitize?: (html: string, config: Record<string, unknown>) => string;
  addHook?: (name: 'uponSanitizeAttribute', hook: (node: unknown, attribute: AttributeEvent) => void) => void;
}

type DOMPurifyModule = DOMPurifyInstance & { default?: DOMPurifyInstance | (() => DOMPurifyInstance) };

const OUTPUT_POLICY = { FORBID_TAGS: FORBIDDEN_OUTPUT_TAGS, FORBID_ATTR: FORBIDDEN_OUTPUT_ATTRIBUTES };

let purifyModule: DOMPurifyModule | null = null;
let purifyInstance: DOMPurifyInstance | null = null;
let purifyPromise: Promise<DOMPurifyModule> | null = null;

function loadDOMPurify(): Promise<DOMPurifyModule> {
  if (purifyModule) return Promise.resolve(purifyModule);
  if (purifyPromise) return purifyPromise;

  purifyPromise = (runtimeImportWithFallback('dompurify', esmShUrl('dompurify@3')) as Promise<DOMPurifyModule>)
    .then((mod) => {
      purifyModule = mod;
      purifyInstance = createInstance(mod);
      return purifyModule;
    })
    .catch(() => {
      // DOMPurify not available — return null, will render unsanitized
      purifyModule = null;
      purifyInstance = null;
      purifyPromise = null;
      return null as unknown as DOMPurifyModule;
    });

  return purifyPromise;
}

/** An instance of our own, so that the hook does not reach the app's use of DOMPurify. */
function createInstance(mod: DOMPurifyModule): DOMPurifyInstance {
  const shared = mod.default ?? mod;
  const instance = typeof shared === 'function' ? shared() : shared;
  instance.addHook?.('uponSanitizeAttribute', (_node, attribute) => {
    if (attribute.attrName === 'style') attribute.attrValue = sanitizeStyleAttribute(attribute.attrValue);
  });
  return instance;
}

/** @internal Exported for testing */
export function escapeHtml(html: string): string {
  return html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeSync(html: string): string {
  return purifyInstance?.sanitize ? purifyInstance.sanitize(html, OUTPUT_POLICY) : escapeHtml(html);
}

// Eagerly attempt to load DOMPurify so it's available for synchronous render
loadDOMPurify();

// ============================================
// Component
// ============================================

interface HtmlViewProps {
  html: string;
  className?: string;
}

function HtmlView({ html, className }: HtmlViewProps): React.ReactElement {
  const [purifyReady, setPurifyReady] = useState(!!purifyModule);

  useEffect(() => {
    if (!purifyModule) {
      loadDOMPurify().then((mod) => {
        if (mod) setPurifyReady(true);
      });
    }
  }, []);

  const sanitized = useMemo(() => sanitizeSync(html), [html, purifyReady]);

  return React.createElement(HtmlRoot, {
    className,
    dangerouslySetInnerHTML: { __html: sanitized },
  });
}

// ============================================
// Renderer
// ============================================

export class HtmlRenderer implements ContentRenderer {
  readonly type = 'html';
  readonly priority = 0;

  canHandle(content: string): boolean {
    return /^\s*</.test(content) && /<\/\w+>/.test(content);
  }

  render(content: string, options?: RenderOptions): React.ReactElement {
    return React.createElement(HtmlView, {
      html: content,
      className: options?.className ?? 'fmcp-html-content',
    });
  }
}

export const htmlRenderer = new HtmlRenderer();
