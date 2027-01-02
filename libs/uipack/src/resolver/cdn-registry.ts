/**
 * CDN Registry
 *
 * Pre-configured CDN URLs for popular npm packages.
 * Maps package names to their CDN URLs for different providers.
 *
 * @packageDocumentation
 */

import type { CDNProvider, CDNRegistry, CDNRegistryEntry } from './types';

/**
 * Built-in CDN registry for popular packages.
 * esm.sh is prioritized as the primary CDN for ESM module loading.
 */
export const DEFAULT_CDN_REGISTRY: CDNRegistry = {
  react: {
    packageName: 'react',
    defaultVersion: '19.3.1',
    // React 19 ships no UMD build, so only esm.sh serves it
    providers: {
      'esm.sh': {
        url: 'https://esm.sh/react@19.3.1',
        esm: true,
        crossorigin: 'anonymous',
      },
    },
    preferredProviders: ['esm.sh'],
    metadata: {
      description: 'A JavaScript library for building user interfaces',
      homepage: 'https://react.dev',
      license: 'MIT',
    },
  },

  'react-dom': {
    packageName: 'react-dom',
    defaultVersion: '19.3.1',
    // React 19 ships no UMD build, so only esm.sh serves it
    providers: {
      'esm.sh': {
        url: 'https://esm.sh/react-dom@19.3.1',
        esm: true,
        crossorigin: 'anonymous',
        peerDependencies: ['react'],
      },
    },
    preferredProviders: ['esm.sh'],
    metadata: {
      description: 'React package for working with the DOM',
      homepage: 'https://react.dev',
      license: 'MIT',
    },
  },

  'chart.js': {
    packageName: 'chart.js',
    defaultVersion: '4.6.3',
    providers: {
      cloudflare: {
        url: 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.6.3/chart.umd.min.js',
        global: 'Chart',
        crossorigin: 'anonymous',
      },
      jsdelivr: {
        url: 'https://cdn.jsdelivr.net/npm/chart.js@4.6.3/dist/chart.umd.min.js',
        global: 'Chart',
        crossorigin: 'anonymous',
      },
      unpkg: {
        url: 'https://unpkg.com/chart.js@4.6.3/dist/chart.umd.min.js',
        global: 'Chart',
        crossorigin: 'anonymous',
      },
    },
    preferredProviders: ['esm.sh', 'cloudflare', 'jsdelivr', 'unpkg'],
    metadata: {
      description: 'Simple yet flexible JavaScript charting library',
      homepage: 'https://www.chartjs.org',
      license: 'MIT',
    },
  },

  d3: {
    packageName: 'd3',
    defaultVersion: '7.9.2',
    providers: {
      cloudflare: {
        url: 'https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.2/d3.min.js',
        integrity: 'sha512-YjIZebu2Da42ahpFnphuC1sqi+UEcWP1UNOVKosYGeqPnXK9GqNBpKS7BMctZQ6fgmQk+I+gi9EqMv95OiO1DA==',
        global: 'd3',
        crossorigin: 'anonymous',
      },
      jsdelivr: {
        url: 'https://cdn.jsdelivr.net/npm/d3@7.9.2/dist/d3.min.js',
        global: 'd3',
        crossorigin: 'anonymous',
      },
      unpkg: {
        url: 'https://unpkg.com/d3@7.9.2/dist/d3.min.js',
        global: 'd3',
        crossorigin: 'anonymous',
      },
    },
    preferredProviders: ['esm.sh', 'cloudflare', 'jsdelivr', 'unpkg'],
    metadata: {
      description: 'Data-Driven Documents',
      homepage: 'https://d3js.org',
      license: 'ISC',
    },
  },

  lodash: {
    packageName: 'lodash',
    defaultVersion: '4.18.1',
    providers: {
      cloudflare: {
        url: 'https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.18.1/lodash.min.js',
        integrity: 'sha512-vkoZU4gpW5I+HkdiePbMF6yiogsbpTAjCq8nC2RfE/mnlWRz5Iyz9eMh5ZPTno/G5FKown4vMi2Ng+rjfpMX0A==',
        global: '_',
        crossorigin: 'anonymous',
      },
      jsdelivr: {
        url: 'https://cdn.jsdelivr.net/npm/lodash@4.18.1/lodash.min.js',
        global: '_',
        crossorigin: 'anonymous',
      },
      unpkg: {
        url: 'https://unpkg.com/lodash@4.18.1/lodash.min.js',
        global: '_',
        crossorigin: 'anonymous',
      },
    },
    preferredProviders: ['esm.sh', 'cloudflare', 'jsdelivr', 'unpkg'],
    metadata: {
      description: 'A modern JavaScript utility library',
      homepage: 'https://lodash.com',
      license: 'MIT',
    },
  },
};

/**
 * Look up a package in the CDN registry.
 */
export function lookupPackage(
  packageName: string,
  registry: CDNRegistry = DEFAULT_CDN_REGISTRY,
): CDNRegistryEntry | undefined {
  return Object.hasOwn(registry, packageName) ? registry[packageName] : undefined;
}

/**
 * Get the CDN URL for a package, trying providers in order.
 */
export function getPackageCDNUrl(
  packageName: string,
  providerOrder: CDNProvider[] = ['esm.sh', 'cloudflare', 'jsdelivr', 'unpkg'],
  registry: CDNRegistry = DEFAULT_CDN_REGISTRY,
): string | undefined {
  const entry = lookupPackage(packageName, registry);
  if (!entry) return undefined;

  for (const provider of providerOrder) {
    const config = entry.providers[provider];
    if (config?.url) {
      return config.url;
    }
  }

  // Fallback: try any available provider
  for (const provider of Object.keys(entry.providers) as CDNProvider[]) {
    const config = entry.providers[provider];
    if (config?.url) {
      return config.url;
    }
  }

  return undefined;
}

/**
 * Get all registered package names.
 */
export function getRegisteredPackages(registry: CDNRegistry = DEFAULT_CDN_REGISTRY): string[] {
  return Object.keys(registry);
}

/**
 * Check if a package is in the registry.
 */
export function isPackageRegistered(packageName: string, registry: CDNRegistry = DEFAULT_CDN_REGISTRY): boolean {
  return Object.hasOwn(registry, packageName);
}

/**
 * Merge custom registry with the default registry.
 */
export function mergeRegistries(customRegistry: CDNRegistry): CDNRegistry {
  return {
    ...DEFAULT_CDN_REGISTRY,
    ...customRegistry,
  };
}

/**
 * Get peer dependencies for a package.
 */
export function getPackagePeerDependencies(
  packageName: string,
  registry: CDNRegistry = DEFAULT_CDN_REGISTRY,
): string[] {
  const entry = lookupPackage(packageName, registry);
  if (!entry) return [];

  for (const provider of Object.keys(entry.providers) as CDNProvider[]) {
    const config = entry.providers[provider];
    if (config?.peerDependencies) {
      return config.peerDependencies;
    }
  }

  return [];
}
