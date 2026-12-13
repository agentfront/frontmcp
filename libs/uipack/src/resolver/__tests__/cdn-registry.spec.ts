/**
 * The packages of the built-in CDN registry, at their latest releases. React 19 ships no UMD build, so React and
 * React DOM resolve to esm.sh whatever the provider order.
 */
import { DEFAULT_CDN_REGISTRY, getPackageCDNUrl } from '../cdn-registry';
import { createEsmShResolver } from '../esm-sh.resolver';

describe('DEFAULT_CDN_REGISTRY', () => {
  it('serves React and React DOM 19.3.1 from esm.sh, for any provider order', () => {
    for (const order of [['esm.sh'], ['cloudflare'], ['jsdelivr'], ['unpkg']] as const) {
      expect(getPackageCDNUrl('react', [...order])).toBe('https://esm.sh/react@19.3.1');
      expect(getPackageCDNUrl('react-dom', [...order])).toBe('https://esm.sh/react-dom@19.3.1');
    }
  });

  it('names no React UMD file, which React 19 does not publish', () => {
    const resolver = createEsmShResolver({ providerOrder: ['cloudflare', 'jsdelivr', 'unpkg'] });

    expect(resolver.resolve('react')?.value).not.toContain('/umd/');
    expect(resolver.resolve('react-dom')?.value).not.toContain('/umd/');
  });

  it('pins chart.js 4.6.3, d3 7.9.2 and lodash 4.18.1, with the cdnjs integrity of the new files', () => {
    expect(DEFAULT_CDN_REGISTRY['chart.js'].defaultVersion).toBe('4.6.3');
    expect(DEFAULT_CDN_REGISTRY['d3'].providers.cloudflare).toMatchObject({
      url: 'https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.2/d3.min.js',
      integrity: 'sha512-YjIZebu2Da42ahpFnphuC1sqi+UEcWP1UNOVKosYGeqPnXK9GqNBpKS7BMctZQ6fgmQk+I+gi9EqMv95OiO1DA==',
    });
    expect(DEFAULT_CDN_REGISTRY['lodash'].providers.cloudflare).toMatchObject({
      url: 'https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.18.1/lodash.min.js',
      integrity: 'sha512-vkoZU4gpW5I+HkdiePbMF6yiogsbpTAjCq8nC2RfE/mnlWRz5Iyz9eMh5ZPTno/G5FKown4vMi2Ng+rjfpMX0A==',
    });
  });
});
