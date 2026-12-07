// Loaded with --import: the packages named in FRONTMCP_HIDDEN_PACKAGES resolve as not installed, for require and import.
import { registerHooks } from 'node:module';

const hiddenPackages = new Set((process.env.FRONTMCP_HIDDEN_PACKAGES ?? '').split(',').filter(Boolean));

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!hiddenPackages.has(specifier)) return nextResolve(specifier, context);
    const notInstalled = new Error(`Cannot find package '${specifier}' imported from ${context.parentURL}`);
    throw Object.assign(notInstalled, { code: 'ERR_MODULE_NOT_FOUND' });
  },
});
