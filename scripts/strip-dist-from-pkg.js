const fs = require('fs');
const path = require('path');

const pkgPath = process.argv[2] || path.resolve(process.cwd(), 'package.json');

if (!fs.existsSync(pkgPath)) {
  console.error(`❌ Error: package.json not found at ${pkgPath}`);
  process.exit(1);
}

let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
} catch (err) {
  console.error(`❌ Error reading or parsing ${pkgPath}:`, err.message);
  process.exit(1);
}

const stripDist = (v) => {
  if (typeof v !== 'string') return v;
  // Strip "./dist/" prefix (build output paths)
  v = v.replace(/^\.\/dist\//, './');
  // Strip "./src/" prefix and change .ts → .js (source paths used in imports field).
  // Negative lookahead leaves .d.ts declaration paths alone — TypeScript only
  // honors .d.ts/.d.mts/.d.cts, so rewriting them to .d.js silently breaks
  // every consumer's `import { defineConfig } from 'frontmcp'` (#364).
  v = v.replace(/^\.\/src\/(?!.*\.d\.ts$)(.+)\.ts$/, './$1.js');
  return v;
};

// A `types` condition on a source file names the declarations the build emits for it
const stripDistTypes = (v) =>
  typeof v === 'string' ? stripDist(v.replace(/^\.\/src\/(?!.*\.d\.ts$)(.+)\.ts$/, './$1.d.ts')) : v;

const walk = (v, condition) => {
  if (Array.isArray(v)) {
    const arr = v.map((x) => walk(x, condition)).filter((x) => x !== undefined);
    return arr.length ? arr : undefined;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === 'development') continue; // drop "development" condition
      const w = walk(val, k);
      if (w !== undefined) out[k] = w; // prune empties
    }
    return Object.keys(out).length ? out : undefined;
  }
  return condition === 'types' ? stripDistTypes(v) : stripDist(v);
};

// Fix top-level fields
if (pkg.main) pkg.main = stripDist(pkg.main);
if (pkg.types) pkg.types = stripDist(pkg.types);
if (pkg.module) pkg.module = stripDist(pkg.module);

// Fix exports map deeply (strip "./dist/" + remove "development")
if (pkg.exports) {
  const cleaned = walk(pkg.exports);
  if (cleaned !== undefined) pkg.exports = cleaned;
  else delete pkg.exports;
}

// Fix imports map deeply (strip "./dist/" + remove "development")
if (pkg.imports) {
  const cleaned = walk(pkg.imports);
  const distDir = path.dirname(pkgPath);
  if (cleaned !== undefined) pkg.imports = withEsmImportTargets(withEsmRuntimeTargets(cleaned, distDir), distDir);
  else delete pkg.imports;
}

/**
 * Point a `browser`, `worker` or `workerd` subpath import at its ESM build when there is one.
 *
 * The ESM bundle (`esm/index.mjs`) imports `#env` and friends through the same `imports` map as
 * the CJS bundle, so a browser bundler resolving `#env` from it got the CJS file. Rollup (Vite 7)
 * cannot see the named exports of esbuild's CJS output and fails the build ("getEnv is not
 * exported by .../browser-env.js"). A Worker bundler (wrangler) got the CJS file too, which
 * `require()`s the CommonJS builds of its dependencies, so the bundle held zod and the MCP SDK in
 * both module formats (#1623). A bundler importing from the ESM bundle now gets the `.mjs` twin;
 * `require` still gets the `.js`. Node keeps resolving the files it resolved before.
 */
function withEsmRuntimeTargets(imports, distDir) {
  const out = {};
  for (const [specifier, entry] of Object.entries(imports)) {
    if (!entry || typeof entry !== 'object') {
      out[specifier] = entry;
      continue;
    }
    const rewritten = { ...entry };
    for (const condition of ['browser', 'worker', 'workerd']) {
      const target = entry[condition];
      if (typeof target !== 'string' || !target.endsWith('.js')) continue;
      const esmTarget = target.replace(/^\.\//, './esm/').replace(/\.js$/, '.mjs');
      if (fs.existsSync(path.join(distDir, esmTarget))) rewritten[condition] = { import: esmTarget, default: target };
    }
    out[specifier] = rewritten;
  }
  return out;
}

// An `import` target is built as CommonJS (.js) next to its ESM twin (esm/*.mjs); an ESM importer gets the twin.
function withEsmImportTargets(imports, distDir) {
  const out = {};
  for (const [specifier, entry] of Object.entries(imports)) {
    const target = entry?.import;
    const esmTarget =
      typeof target === 'string' ? target.replace(/^\.\//, './esm/').replace(/\.js$/, '.mjs') : undefined;
    out[specifier] =
      esmTarget && target.endsWith('.js') && fs.existsSync(path.join(distDir, esmTarget))
        ? { ...entry, import: esmTarget }
        : entry;
  }
  return out;
}

// Fix bin map deeply (strip "./dist/")
if (pkg.bin) {
  const cleaned = walk(pkg.bin);
  if (cleaned !== undefined) pkg.bin = cleaned;
  else delete pkg.bin;
}

delete pkg.scripts;

try {
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`✅ Rewrote ${pkgPath}: removed "./dist/" and stripped "development" conditions from exports.`);
} catch (err) {
  console.error(`❌ Error writing ${pkgPath}:`, err.message);
  process.exit(1);
}

// Generate ESM package.json with type:module and adjusted paths
const esmDir = path.join(path.dirname(pkgPath), 'esm');
if (fs.existsSync(esmDir)) {
  // If the package uses subpath imports (#-prefixed), skip the ESM package.json
  // entirely. Node.js resolves #imports from the nearest package.json, and ESM
  // targets can't use "../" (must start with "./"). Without an ESM package.json,
  // Node.js falls through to the root dist/package.json which has correct "./"
  // paths. The .mjs extension already signals ESM to Node.js and bundlers.
  if (pkg.imports) {
    // Remove any existing ESM package.json to avoid stale files
    const esmPkgPath = path.join(esmDir, 'package.json');
    if (fs.existsSync(esmPkgPath)) {
      fs.unlinkSync(esmPkgPath);
    }
    console.log(`✅ Skipped ESM package.json for ${pkg.name} (uses subpath imports).`);
  } else {
    const esmPkg = JSON.parse(JSON.stringify(pkg)); // Deep clone

    // Add type: module for ESM
    esmPkg.type = 'module';

    // Adjust paths: ESM files stay relative (./), CJS/types go up one level (../)
    const adjustForEsm = (v) => {
      if (typeof v !== 'string') return v;
      // ESM files (.mjs) stay relative - they're in this folder
      if (v.endsWith('.mjs')) {
        return v.replace('./esm/', './');
      }
      // CJS/types files go up one level to parent dist folder
      if (v.startsWith('./')) {
        return '..' + v.slice(1);
      }
      return v;
    };

    // Fix top-level fields
    if (esmPkg.main) esmPkg.main = adjustForEsm(esmPkg.main);
    if (esmPkg.types) esmPkg.types = adjustForEsm(esmPkg.types);
    if (esmPkg.module) esmPkg.module = adjustForEsm(esmPkg.module);

    // Fix exports map recursively
    const walkEsm = (v) => {
      if (Array.isArray(v)) return v.map(walkEsm);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) {
          out[k] = walkEsm(val);
        }
        return out;
      }
      return adjustForEsm(v);
    };

    if (esmPkg.exports) {
      esmPkg.exports = walkEsm(esmPkg.exports);
    }

    // Fix bin paths if present
    if (esmPkg.bin) {
      esmPkg.bin = walkEsm(esmPkg.bin);
    }

    const esmPkgPath = path.join(esmDir, 'package.json');
    try {
      fs.writeFileSync(esmPkgPath, JSON.stringify(esmPkg, null, 2) + '\n');
      console.log(`✅ Generated ${esmPkgPath} with type:module and adjusted paths.`);
    } catch (err) {
      console.error(`❌ Error writing ESM package.json:`, err.message);
      process.exit(1);
    }
  }
}

// A browser-conditioned build (dist/browser, the `browser` export of @frontmcp/sdk) needs no
// package.json of its own: its `#` imports were resolved when it was built, and the .mjs / .cjs
// extensions give the module format. The build copies the source package.json there (source paths,
// "development" conditions), so remove it and let dist/package.json apply.
const browserPkgPath = path.join(path.dirname(pkgPath), 'browser', 'package.json');
if (fs.existsSync(browserPkgPath)) {
  fs.unlinkSync(browserPkgPath);
  console.log(`✅ Removed the copied ${browserPkgPath}.`);
}
