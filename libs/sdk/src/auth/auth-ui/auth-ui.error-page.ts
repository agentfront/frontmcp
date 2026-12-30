import { builtInAuthPageHeaders } from '@frontmcp/auth';

import { httpRespond, type ScopeEntry } from '../../common';
import { buildAuthUiPage } from './auth-ui.render';
import { buildErrorState } from './auth-ui.state';

/** The answer to a sign-in that cannot go on: the server's `auth.ui.error` page, else the built-in one. */
export function authErrorResponse(
  scope: Pick<ScopeEntry, 'authUi' | 'fullPath'>,
  description: string,
  builtInPage: () => string,
  status: number,
): ReturnType<typeof httpRespond.html> {
  const page =
    scope.authUi &&
    buildAuthUiPage({
      registry: scope.authUi,
      slot: 'error',
      state: buildErrorState({ error: description }),
      fullPath: scope.fullPath,
    });
  if (page) return httpRespond.html(page.html, status, page.headers);
  return httpRespond.html(builtInPage(), status, builtInAuthPageHeaders({ csp: 'inline' }));
}
