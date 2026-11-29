/**
 * Auth UI Module
 *
 * Server-side HTML templates for OAuth authorization flows.
 */

// Base Layout
export {
  CDN,
  DEFAULT_THEME,
  baseLayout,
  createLayout,
  authLayout,
  centeredCardLayout,
  wideLayout,
  extraWideLayout,
  escapeHtml,
  BUILT_IN_AUTH_PAGE_CSP,
  INLINE_AUTH_PAGE_CSP,
  builtInAuthPageHeaders,
} from './base-layout';
export type { ThemeColors, ThemeFonts, ThemeConfig, BaseLayoutOptions } from './base-layout';

// Templates
export {
  buildConsentPage,
  buildIncrementalAuthPage,
  buildFederatedLoginPage,
  buildFederatedStepPage,
  buildToolConsentPage,
  buildClientApprovalPage,
  buildLoginPage,
  buildConnectPage,
  buildConnectSuccessPage,
  buildErrorPage,
  renderToHtml,
} from './templates';
export type {
  AppAuthCard,
  ProviderCard,
  FederatedStepView,
  ToolCard,
  LoginExtraField,
  ConsentHiddenField,
  ClientDetails,
} from './templates';

// Local-login rendering helper (Checkpoint 3a)
export { renderLocalLoginPage, toLoginExtraFields, withoutSecretFieldValues } from './local-login.helper';
