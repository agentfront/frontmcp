import 'reflect-metadata';

import { WebMcpPlugin, type ModelContext } from '@frontmcp/plugin-webmcp';
import { create } from '@frontmcp/sdk';

import { CheckOut, ResetShop, SearchProducts } from './app';

export interface ShopServerOptions {
  /** Who is signed in to the page, asked again for each call. */
  currentUser?: () => string | undefined;
  /** In place of `document.modelContext`: a polyfill, the list at build time (`list-tools.ts`) or a test. */
  modelContext?: ModelContext;
}

/** The server that runs in the page. Call it from the page's own script. */
export function createShopServer({ currentUser, modelContext }: ShopServerOptions = {}) {
  return create({
    info: { name: 'shop', version: '1.0.0' },
    tools: [SearchProducts, CheckOut, ResetShop],
    plugins: [
      WebMcpPlugin.init({
        prefix: 'shop.',
        authContext: () => {
          const sub = currentUser?.();
          return sub ? { user: { sub } } : {}; // anonymous until someone signs in
        },
        ...(modelContext && { modelContext }),
      }),
    ],
  });
}
