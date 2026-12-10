/**
 * `ManagedEdgeOptions.confirm` is declared in this package, so that its types resolve without
 * `@frontmcp/plugin-skilled-openapi`, an optional peer. It must stay the plugin's `confirm` option: the type
 * assertions below fail the `typecheck` target when the two drift apart.
 */
import {
  skilledOpenApiPluginOptionsSchema,
  type SkilledOpenApiPluginOptionsInput,
} from '@frontmcp/plugin-skilled-openapi';

import { buildManagedOpenApiPluginOptions, type ManagedEdgeConfirmOptions, type ManagedEdgeOptions } from '../managed';

type PluginConfirm = NonNullable<SkilledOpenApiPluginOptionsInput['confirm']>;
type AssertTrue<T extends true> = T;
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type _ConfirmToPlugin = AssertTrue<MutuallyAssignable<ManagedEdgeConfirmOptions, PluginConfirm>>;
type _SameFields = AssertTrue<MutuallyAssignable<keyof ManagedEdgeConfirmOptions, keyof PluginConfirm>>;
type _ManagedOption = AssertTrue<
  MutuallyAssignable<NonNullable<ManagedEdgeOptions['confirm']>, ManagedEdgeConfirmOptions>
>;

const MANAGED: ManagedEdgeOptions = {
  loadPlugin: () => Promise.resolve({}),
  endpoint: 'https://cloud.frontmcp.dev/v1/bundles/acme',
  authToken: 'pinned-jwt',
  expectedAudience: 'acme-mcp',
  jwksUrl: 'https://cloud.frontmcp.dev/.well-known/jwks.json',
  expectedIssuer: 'https://cloud.frontmcp.dev',
};

describe('ManagedEdgeOptions.confirm', () => {
  it("takes every value of the plugin's confirm option, which the plugin's schema accepts", () => {
    const fromPlugin: PluginConfirm = {
      methods: ['DELETE', 'PATCH'],
      tags: ['destructive'],
      operations: ['voidInvoice'],
      whenUnsupported: 'allow',
    };
    const confirm: ManagedEdgeConfirmOptions = fromPlugin;
    const back: PluginConfirm = confirm;

    const options = buildManagedOpenApiPluginOptions({ ...MANAGED, confirm });

    expect(skilledOpenApiPluginOptionsSchema.parse(options).confirm).toEqual(back);
  });

  it('refuses at compile time what the plugin refuses', () => {
    // @ts-expect-error -- not an HTTP method the plugin names
    const method: ManagedEdgeConfirmOptions = { methods: ['TRACE'] };
    // @ts-expect-error -- 'ask' is not a whenUnsupported the plugin takes
    const unsupported: ManagedEdgeConfirmOptions = { whenUnsupported: 'ask' };

    for (const confirm of [method, unsupported]) {
      const options = buildManagedOpenApiPluginOptions({ ...MANAGED, confirm });
      expect(skilledOpenApiPluginOptionsSchema.safeParse(options).success).toBe(false);
    }
  });
});
