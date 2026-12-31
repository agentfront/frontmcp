/**
 * Shell Module
 *
 * HTML shell builder for wrapping UI widget content with
 * CSP, data injection, and bridge runtime.
 *
 * @packageDocumentation
 */

// Types
export type {
  ShellConfig,
  ShellResult,
  CSPConfig,
  WidgetSizing,
  ShellMountDescriptor,
  ShellDataInjectionDescriptor,
} from './types';

// Builder
export { buildShell } from './builder';

// Sizing CSS
export { buildSizingStyleTag } from './sizing-css';

// URL-served widgets
export { buildUrlWidgetShell, widgetUrlOrigin, type UrlWidgetShellOptions } from './url-widget-shell';

// CSP
export {
  DEFAULT_CDN_DOMAINS,
  DEFAULT_CSP_DIRECTIVES,
  RESTRICTIVE_CSP_DIRECTIVES,
  buildCSPDirectives,
  buildCSPMetaTag,
  validateCSPDomain,
  sanitizeCSPDomains,
} from './csp';

// Data Injector
export {
  buildDataInjectionScript,
  buildCustomDataInjectionScript,
  createTemplateHelpers,
  hasSizing,
  type TemplateHelpers,
} from './data-injector';

// Trusted Markup
export { html, trustedHtml, isTrustedHtml, type TrustedHtml } from './trusted-html';

// Markup Sanitizer (`ui.contentSecurity`)
export { sanitizeStyleAttribute } from './sanitize-css';
export { sanitizeHtml, describeContentSecurityProblems, DEFAULT_MAX_MARKUP_LENGTH } from './sanitize-html';

// Custom Shell Types
export type {
  ShellPlaceholderName,
  InlineShellSource,
  UrlShellSource,
  NpmShellSource,
  CustomShellSource,
  ShellTemplateValidation,
  ResolvedShellTemplate,
  ShellPlaceholderValues,
} from './custom-shell-types';
export {
  SHELL_PLACEHOLDER_NAMES,
  SHELL_PLACEHOLDERS,
  REQUIRED_PLACEHOLDERS,
  OPTIONAL_PLACEHOLDERS,
  isInlineShellSource,
  isUrlShellSource,
  isNpmShellSource,
} from './custom-shell-types';

// Custom Shell Validator
export { validateShellTemplate } from './custom-shell-validator';

// Custom Shell Applier
export { applyShellTemplate } from './custom-shell-applier';

// Custom Shell Resolver
export { resolveShellTemplate, clearShellTemplateCache } from './custom-shell-resolver';
export type { ResolveShellOptions } from './custom-shell-resolver';
