#!/bin/bash
set -e

# E2E Test Script for FrontMCP CLI
# This script:
# 1. Starts a local Verdaccio registry
# 2. Builds and publishes all @frontmcp packages
# 3. Runs E2E tests using the local registry
# 4. Cleans up

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
E2E_DIR="$SCRIPT_DIR"
VERDACCIO_PORT=14873
VERDACCIO_URL="http://localhost:$VERDACCIO_PORT"
TEST_DIR=$(mktemp -d)
NPM_CACHE_DIR=$(mktemp -d)
VERDACCIO_PID=""

# Detect Docker availability
DOCKER_AVAILABLE=false
if docker info >/dev/null 2>&1; then
  DOCKER_AVAILABLE=true
fi

cleanup() {
  echo "🧹 Cleaning up..."
  if [ -n "$VERDACCIO_PID" ]; then
    kill "$VERDACCIO_PID" 2>/dev/null || true
  fi
  # Remove Docker images created during E2E tests
  if [ "$DOCKER_AVAILABLE" = "true" ]; then
    for img_pattern in "test-npm-docker*" "test-yarn-docker*"; do
      docker images -q "$img_pattern" 2>/dev/null | xargs -r docker rmi 2>/dev/null || true
    done
  fi
  rm -rf "$TEST_DIR"
  rm -rf "$NPM_CACHE_DIR"
  rm -rf "$E2E_DIR/storage"
  rm -f "$ROOT_DIR/.npmrc.e2e"
  echo "✅ Cleanup complete"
}

# Patch a Dockerfile to also copy registry config so Docker build can reach Verdaccio
patch_dockerfile_for_registry() {
  local dockerfile="$1"
  local config_file="$2"  # .npmrc or .yarnrc
  # Insert COPY for registry config before each lockfile COPY line (portable sed)
  sed -i.bak "s|^COPY package|COPY ${config_file}* ./\\
COPY package|" "$dockerfile"
  rm -f "${dockerfile}.bak"
  # Verify the patch was applied
  if ! grep -qF "COPY ${config_file}" "$dockerfile"; then
    echo "patch_dockerfile_for_registry: no COPY package line found in $dockerfile"
    return 1
  fi
}

trap cleanup EXIT

echo "📦 FrontMCP CLI E2E Tests"
echo "=========================="
echo ""

# The Verdaccio the repository pins
VERDACCIO_BIN="$ROOT_DIR/node_modules/.bin/verdaccio"
if [ ! -x "$VERDACCIO_BIN" ]; then
  echo "❌ Verdaccio not found: run yarn install first"
  exit 1
fi

# Start Verdaccio
echo "🚀 Starting Verdaccio on port $VERDACCIO_PORT..."
cd "$E2E_DIR"
"$VERDACCIO_BIN" --config verdaccio.config.yaml --listen $VERDACCIO_PORT &
VERDACCIO_PID=$!

# Wait for Verdaccio to start
echo "⏳ Waiting for Verdaccio to start..."
for i in {1..30}; do
  if curl -s "$VERDACCIO_URL" > /dev/null 2>&1; then
    echo "✅ Verdaccio is running"
    break
  fi
  sleep 1
done

if ! curl -s "$VERDACCIO_URL" > /dev/null 2>&1; then
  echo "❌ Failed to start Verdaccio"
  exit 1
fi

# Set npm registry and auth for local Verdaccio
export npm_config_registry="$VERDACCIO_URL"

# Use a temporary npm cache to avoid permission issues with the global cache
export npm_config_cache="$NPM_CACHE_DIR"

# Create a local .npmrc with auth token for publishing
echo "//localhost:$VERDACCIO_PORT/:_authToken=fake-token-for-e2e" > "$ROOT_DIR/.npmrc.e2e"
export NPM_CONFIG_USERCONFIG="$ROOT_DIR/.npmrc.e2e"

cd "$ROOT_DIR"

# Get package lists dynamically from Nx
echo "📋 Discovering packages from Nx..."

# Get libs packages (excludes demo-*; the plugins and adapters meta-packages and skill-bundles are handled separately)
LIBS_PACKAGES=($(npx nx show projects --json 2>/dev/null | node --input-type=module -e "
import fs from 'fs';
const data = JSON.parse(fs.readFileSync('/dev/stdin', 'utf8'));
const libs = data.filter(p => {
  if (p.startsWith('demo')) return false;
  if (p.startsWith('plugin-') || p.startsWith('adapter-')) return false;
  if (p.startsWith('@')) return false;
  if (p === 'plugins' || p === 'adapters' || p === 'skill-bundles') return false;
  return true;
});
console.log(libs.join(' '));
"))

# Get plugin packages dynamically
PLUGIN_PACKAGES=($(npx nx show projects --projects "plugin-*" --json 2>/dev/null | node -e "
console.log(JSON.parse(require('fs').readFileSync(0, 'utf8')).join(' '));
"))

# Get adapter packages dynamically
ADAPTER_PACKAGES=($(npx nx show projects --projects "adapter-*" --json 2>/dev/null | node -e "
console.log(JSON.parse(require('fs').readFileSync(0, 'utf8')).join(' '));
"))

echo "  Libs: ${LIBS_PACKAGES[*]}"
echo "  Plugins: ${PLUGIN_PACKAGES[*]}"
echo "  Adapters: ${ADAPTER_PACKAGES[*]}"

# Build all publishable packages (exclude demo apps)
echo ""
echo "🔨 Building packages..."
npx nx run-many -t build --exclude="demo-*,@frontmcp/source" --parallel=5

# Clean old storage to avoid version conflicts
rm -rf "$E2E_DIR/storage"

# Publish packages to local registry
# Order matters: dependencies must be published before dependents
echo "📤 Publishing packages to local registry..."

# First publish libs packages
for pkg in "${LIBS_PACKAGES[@]}"; do
  echo "  Publishing libs/$pkg..."
  if [ -d "libs/$pkg/dist" ]; then
    cd "libs/$pkg/dist"
    if npm publish --registry "$VERDACCIO_URL" --access public --tag next 2>&1; then
      echo "    ✅ Published successfully"
    else
      echo "    ⚠️  Publish failed (may already exist or missing dependency)"
    fi
    cd "$ROOT_DIR"
  else
    echo "    ⚠️  No dist folder found for libs/$pkg"
  fi
done

# Then the adapters, skill-bundles, which depends on one, the meta-package of both, and the plugins and theirs
for dir in "${ADAPTER_PACKAGES[@]/#/adapters/}" libs/skill-bundles libs/adapters "${PLUGIN_PACKAGES[@]/#/plugins/}" libs/plugins; do
  echo "  Publishing $dir..."
  if [ -d "$dir/dist" ]; then
    cd "$dir/dist"
    if npm publish --registry "$VERDACCIO_URL" --access public --tag next 2>&1; then
      echo "    ✅ Published successfully"
    else
      echo "    ⚠️  Publish failed (may already exist or missing dependency)"
    fi
    cd "$ROOT_DIR"
  else
    echo "    ⚠️  No dist folder found for $dir"
  fi
done

echo ""
echo "🧪 Running E2E tests..."
echo ""

# Test 1: Create a new project with default options
echo "Test 1: Create project with --yes flag (Docker target)"
cd "$TEST_DIR"
npx --registry "$VERDACCIO_URL" frontmcp create test-docker-app --yes

if [ -d "test-docker-app" ] && [ -f "test-docker-app/package.json" ]; then
  echo "  ✅ Project created successfully"

  if [ -f "test-docker-app/ci/Dockerfile" ]; then
    echo "  ✅ Dockerfile created in ci/"
  else
    echo "  ❌ Dockerfile not found"
    exit 1
  fi

  if [ -f "test-docker-app/ci/docker-compose.yml" ]; then
    echo "  ✅ docker-compose.yml created in ci/"
  else
    echo "  ❌ docker-compose.yml not found"
    exit 1
  fi
else
  echo "  ❌ Project creation failed"
  exit 1
fi

# Test 2: Create a Vercel project
echo ""
echo "Test 2: Create project with --target vercel"
npx --registry "$VERDACCIO_URL" frontmcp create test-vercel-app --yes --target vercel

if [ -f "test-vercel-app/vercel.json" ]; then
  echo "  ✅ vercel.json created"
else
  echo "  ❌ vercel.json not found"
  exit 1
fi

# Test 3: Create a Lambda project
echo ""
echo "Test 3: Create project with --target lambda"
npx --registry "$VERDACCIO_URL" frontmcp create test-lambda-app --yes --target lambda

if [ -f "test-lambda-app/ci/template.yaml" ]; then
  echo "  ✅ SAM template.yaml created in ci/"
else
  echo "  ❌ template.yaml not found"
  exit 1
fi

# Test 4: Create a Cloudflare project
echo ""
echo "Test 4: Create project with --target cloudflare"
npx --registry "$VERDACCIO_URL" frontmcp create test-cf-app --yes --target cloudflare

if [ -f "test-cf-app/wrangler.toml" ]; then
  echo "  ✅ wrangler.toml created"
else
  echo "  ❌ wrangler.toml not found"
  exit 1
fi

# Test 5: Create project without GitHub Actions
echo ""
echo "Test 5: Create project with --no-cicd"
npx --registry "$VERDACCIO_URL" frontmcp create test-no-cicd --yes --no-cicd

if [ ! -d "test-no-cicd/.github" ]; then
  echo "  ✅ GitHub Actions not created (as expected)"
else
  echo "  ❌ GitHub Actions should not have been created"
  exit 1
fi

# Test 6: Create project without Redis
echo ""
echo "Test 6: Create project with --redis none"
npx --registry "$VERDACCIO_URL" frontmcp create test-no-redis --yes --redis none

if grep -q "redis" "test-no-redis/ci/docker-compose.yml" 2>/dev/null; then
  echo "  ❌ Redis should not be in docker-compose.yml"
  exit 1
else
  echo "  ✅ docker-compose.yml created without Redis"
fi

# Test 7: Verify project can install dependencies
echo ""
echo "Test 7: Install dependencies in created project"
cd test-docker-app
npm install --registry "$VERDACCIO_URL"
if [ $? -eq 0 ]; then
  echo "  ✅ Dependencies installed successfully"
else
  echo "  ❌ Failed to install dependencies"
  exit 1
fi

# Test 8: Verify TypeScript compilation works (catches export type issues)
# This is the critical test that catches bugs like missing "export type" keywords
# which work in development (via path mappings) but fail in published packages
echo ""
echo "Test 8: TypeScript compilation check (catches export type bugs)"
npx tsc --noEmit
if [ $? -eq 0 ]; then
  echo "  ✅ TypeScript compilation successful"
else
  echo "  ❌ TypeScript compilation failed"
  echo "  This often indicates missing or incorrect exports in published packages"
  echo "  Common cause: using 'export { Type }' instead of 'export type { Type }'"
  exit 1
fi

# Test 9: Verify ESM module resolution works
echo ""
echo "Test 9: ESM module resolution check"
node --input-type=module -e "
import('@frontmcp/sdk').then(m => {
  if (m.FrontMcpInstance) {
    console.log('  ✅ ESM import successful');
    process.exit(0);
  } else {
    console.log('  ❌ FrontMcpInstance not exported');
    process.exit(1);
  }
}).catch(e => {
  console.log('  ❌ ESM import failed:', e.message);
  process.exit(1);
});
"
if [ $? -ne 0 ]; then
  exit 1
fi

# Test 10: Run generated e2e tests (optional, can be slow)
if [ "${RUN_GENERATED_E2E:-false}" = "true" ]; then
  echo ""
  echo "Test 10: Run generated e2e tests"
  npm run test:e2e
  if [ $? -eq 0 ]; then
    echo "  ✅ Generated e2e tests passed"
  else
    echo "  ❌ Generated e2e tests failed"
    exit 1
  fi
fi

# Test 11: Create npm project, install deps, and build Docker image
if [ "$DOCKER_AVAILABLE" = "true" ]; then
  echo ""
  echo "Test 11: Create npm project + Docker build"
  cd "$TEST_DIR"
  npx --registry "$VERDACCIO_URL" frontmcp create test-npm-docker --yes --pm npm

  if [ ! -d "test-npm-docker" ] || [ ! -f "test-npm-docker/package.json" ]; then
    echo "  ❌ Failed to create test-npm-docker project"
    exit 1
  fi
  cd test-npm-docker

  # Configure registry for Verdaccio
  echo "registry=$VERDACCIO_URL" > .npmrc
  if ! npm install --registry "$VERDACCIO_URL"; then
    echo "  ❌ npm install failed"
    exit 1
  fi
  echo "  ✅ npm install succeeded"

  # Patch Dockerfile to copy .npmrc so Docker build uses Verdaccio registry
  patch_dockerfile_for_registry ci/Dockerfile .npmrc

  # Build with host networking so npm ci can reach Verdaccio at localhost
  if ! docker build --network host -t test-npm-docker -f ci/Dockerfile .; then
    echo "  ❌ npm docker:build failed"
    exit 1
  fi
  echo "  ✅ npm docker:build succeeded"

  # The image serves without the frontmcp CLI, a devDependency the Dockerfile prunes (BC2-162)
  if docker run --rm test-npm-docker test ! -e node_modules/frontmcp; then
    echo "  ✅ The image holds no frontmcp CLI"
  else
    echo "  ❌ The image still holds the frontmcp CLI"
    exit 1
  fi
  CONTAINER=$(docker run -d -p 127.0.0.1::3000 -e MCP_SESSION_SECRET="$(openssl rand -hex 32)" test-npm-docker)
  HOST_PORT=$(docker port "$CONTAINER" 3000 | head -1 | awk -F: '{print $NF}')
  HEALTHY=false
  for i in {1..30}; do
    if curl -sf "http://127.0.0.1:$HOST_PORT/health" > /dev/null; then
      HEALTHY=true
      break
    fi
    sleep 1
  done
  if [ "$HEALTHY" = "true" ]; then
    echo "  ✅ The container answers /health"
    docker rm -f "$CONTAINER" > /dev/null
  else
    echo "  ❌ The container does not answer /health"
    docker logs "$CONTAINER" 2>&1 | tail -20
    docker rm -f "$CONTAINER" > /dev/null
    exit 1
  fi
  cd "$TEST_DIR"
else
  echo ""
  echo "Test 11: ⏭️  Skipped (Docker not available)"
fi

# Test 12: Create yarn project, install deps, and build Docker image
if [ "$DOCKER_AVAILABLE" = "true" ]; then
  echo ""
  echo "Test 12: Create yarn project + Docker build"
  cd "$TEST_DIR"
  npx --registry "$VERDACCIO_URL" frontmcp create test-yarn-docker --yes --pm yarn

  if [ ! -d "test-yarn-docker" ] || [ ! -f "test-yarn-docker/package.json" ]; then
    echo "  ❌ Failed to create test-yarn-docker project"
    exit 1
  fi
  cd test-yarn-docker

  # Configure registry for host install (Yarn Classic reads .npmrc)
  echo "registry=$VERDACCIO_URL" > .npmrc
  if ! yarn install --registry "$VERDACCIO_URL"; then
    echo "  ❌ yarn install failed"
    exit 1
  fi
  echo "  ✅ yarn install succeeded"

  # Patch Dockerfile to copy .npmrc so Docker build uses Verdaccio registry
  patch_dockerfile_for_registry ci/Dockerfile .npmrc

  # Build with host networking so yarn can reach Verdaccio at localhost
  if ! docker build --network host -t test-yarn-docker -f ci/Dockerfile .; then
    echo "  ❌ yarn docker:build failed"
    exit 1
  fi
  echo "  ✅ yarn docker:build succeeded"
  cd "$TEST_DIR"
else
  echo ""
  echo "Test 12: ⏭️  Skipped (Docker not available)"
fi

# Test 13: Build executable bundle (server-only)
echo ""
echo "Test 13: Build executable bundle (server-only)"
cd "$TEST_DIR/test-docker-app"

# Get the project name from package.json
APP_NAME=$(node -e "console.log(require('./package.json').name)")

if npx --registry "$VERDACCIO_URL" frontmcp build --target node 2>&1; then
  echo "  ✅ frontmcp build --target node succeeded"
else
  echo "  ❌ frontmcp build --target node failed"
  exit 1
fi

# Verify output artifacts (build targets output to dist/{target}/)
if [ -f "dist/node/${APP_NAME}.bundle.js" ]; then
  echo "  ✅ Server bundle exists: dist/node/${APP_NAME}.bundle.js"
else
  echo "  ❌ Server bundle not found: dist/node/${APP_NAME}.bundle.js"
  exit 1
fi

if [ -f "dist/node/${APP_NAME}.manifest.json" ]; then
  echo "  ✅ Manifest exists: dist/node/${APP_NAME}.manifest.json"
else
  echo "  ❌ Manifest not found: dist/node/${APP_NAME}.manifest.json"
  exit 1
fi

if [ -f "dist/node/${APP_NAME}" ] && [ -x "dist/node/${APP_NAME}" ]; then
  echo "  ✅ Runner script exists and is executable"
else
  echo "  ❌ Runner script not found or not executable: dist/node/${APP_NAME}"
  exit 1
fi

if [ -f "dist/node/install-${APP_NAME}.sh" ]; then
  echo "  ✅ Installer script exists: dist/node/install-${APP_NAME}.sh"
else
  echo "  ❌ Installer script not found: dist/node/install-${APP_NAME}.sh"
  exit 1
fi

# Test 14: Build executable bundle with CLI
echo ""
echo "Test 14: Build executable bundle with CLI"
cd "$TEST_DIR/test-docker-app"
rm -rf dist

if npx --registry "$VERDACCIO_URL" frontmcp build --target cli --js 2>&1; then
  echo "  ✅ frontmcp build --target cli --js succeeded"
else
  echo "  ❌ frontmcp build --target cli --js failed"
  exit 1
fi

# Verify CLI bundle exists (CLI target outputs to dist/cli/)
if [ -f "dist/cli/${APP_NAME}-cli.bundle.js" ]; then
  echo "  ✅ CLI bundle exists: dist/cli/${APP_NAME}-cli.bundle.js"
else
  echo "  ❌ CLI bundle not found: dist/cli/${APP_NAME}-cli.bundle.js"
  exit 1
fi

# Verify CLI manifest and runner exist before reading them
CLI_MANIFEST_PATH="dist/cli/${APP_NAME}.manifest.json"
CLI_RUNNER_PATH="dist/cli/${APP_NAME}"

if [ -f "$CLI_MANIFEST_PATH" ]; then
  echo "  ✅ CLI manifest exists: $CLI_MANIFEST_PATH"
else
  echo "  ❌ CLI manifest not found: $CLI_MANIFEST_PATH"
  exit 1
fi

if [ -f "$CLI_RUNNER_PATH" ]; then
  echo "  ✅ CLI runner exists: $CLI_RUNNER_PATH"
else
  echo "  ❌ CLI runner not found: $CLI_RUNNER_PATH"
  exit 1
fi

# Verify manifest has CLI metadata
if command -v jq &> /dev/null; then
  CLI_ENABLED=$(jq -r '.cli.enabled' "$CLI_MANIFEST_PATH" 2>/dev/null)
  CLI_TOOL_COUNT=$(jq -r '.cli.toolCount' "$CLI_MANIFEST_PATH" 2>/dev/null)

  if [ "$CLI_ENABLED" = "true" ]; then
    echo "  ✅ Manifest cli.enabled = true"
  else
    echo "  ❌ Manifest cli.enabled != true (got: $CLI_ENABLED)"
    exit 1
  fi

  if [ "$CLI_TOOL_COUNT" != "null" ] && [ "$CLI_TOOL_COUNT" != "0" ] && [ -n "$CLI_TOOL_COUNT" ]; then
    echo "  ✅ Manifest cli.toolCount = $CLI_TOOL_COUNT"
  else
    echo "  ⚠️  Manifest cli.toolCount = $CLI_TOOL_COUNT (may be 0 if no tools)"
  fi
else
  echo "  ⚠️  jq not installed, skipping manifest JSON checks"
fi

# Verify runner script references CLI bundle
RUNNER_CONTENT=$(cat "$CLI_RUNNER_PATH")
if echo "$RUNNER_CONTENT" | grep -q "cli.bundle.js"; then
  echo "  ✅ Runner script references CLI bundle"
else
  echo "  ❌ Runner script does not reference CLI bundle"
  exit 1
fi

# Test 15: Run produced CLI --help
echo ""
echo "Test 15: Run produced CLI --help"
cd "$TEST_DIR/test-docker-app"

help_output=$(node "dist/cli/${APP_NAME}-cli.bundle.js" --help 2>&1) && help_exit=0 || help_exit=$?
if [ "$help_exit" -eq 0 ]; then
  echo "  ✅ CLI --help exited successfully"
  echo "$help_output" | head -5 | sed 's/^/    /'
else
  echo "  ❌ CLI --help failed (exit code: $help_exit)"
  echo "$help_output" | tail -5 | sed 's/^/    /'
  exit 1
fi

# Test 16: Run produced CLI tool subcommand --help (if tools exist)
echo ""
echo "Test 16: Run produced CLI subcommand --help"
cd "$TEST_DIR/test-docker-app"

# Get the first tool command from the Commands section of help output
FIRST_CMD=$(node "dist/cli/${APP_NAME}-cli.bundle.js" --help 2>&1 | sed -n '/^Commands:/,/^$/p' | grep -E '^\s+\S+' | head -1 | awk '{print $1}' || true)

if [ -n "$FIRST_CMD" ] && [ "$FIRST_CMD" != "help" ]; then
  if node "dist/cli/${APP_NAME}-cli.bundle.js" "$FIRST_CMD" --help > /dev/null 2>&1; then
    echo "  ✅ CLI subcommand '$FIRST_CMD --help' exited successfully"
  else
    echo "  ⚠️  CLI subcommand '$FIRST_CMD --help' failed (may not have subcommands)"
  fi
else
  echo "  ⚠️  No tool subcommands found in --help output (app may have no tools)"
fi

# Test 16b: mcpb and the single-binary CLI inline the SDK, so an optional peer the project
# lacks (@frontmcp/host-express) has to stay a runtime require()
echo ""
echo "Test 16b: Build the mcpb bundle and the single-binary CLI"
cd "$TEST_DIR/test-docker-app"
rm -rf dist

if npx --registry "$VERDACCIO_URL" frontmcp build --target mcpb 2>&1; then
  echo "  ✅ frontmcp build --target mcpb succeeded"
else
  echo "  ❌ frontmcp build --target mcpb failed"
  exit 1
fi

if ls dist/mcpb/*.mcpb > /dev/null 2>&1; then
  echo "  ✅ MCPB archive exists: $(ls dist/mcpb/*.mcpb)"
else
  echo "  ❌ MCPB archive not found in dist/mcpb/"
  exit 1
fi

rm -rf dist
if npx --registry "$VERDACCIO_URL" frontmcp build --target cli 2>&1; then
  echo "  ✅ frontmcp build --target cli succeeded"
else
  echo "  ❌ frontmcp build --target cli failed"
  exit 1
fi

if "dist/cli/${APP_NAME}" --help > /dev/null 2>&1; then
  echo "  ✅ Single-binary CLI --help exited successfully"
else
  echo "  ❌ Single-binary CLI --help failed: dist/cli/${APP_NAME}"
  exit 1
fi

cd "$TEST_DIR"

# Test 17: Nx workspace whose sample app registers its files by discovery (#1845)
echo ""
echo "Test 17: Create an Nx workspace with --discover and build its app"
cd "$TEST_DIR"
if npx --registry "$VERDACCIO_URL" frontmcp create test-nx-discover --nx --discover --pm npm; then
  echo "  ✅ frontmcp create --nx --discover succeeded"
else
  echo "  ❌ frontmcp create --nx --discover failed"
  exit 1
fi

NX_APP="$TEST_DIR/test-nx-discover/apps/demo"
if grep -q 'discover: discovered' "$NX_APP/src/demo.app.ts" \
  && grep -q 'discover: true' "$NX_APP/frontmcp.config.ts" \
  && [ -f "$NX_APP/src/discovered.generated.ts" ]; then
  echo "  ✅ Sample app registers the discovered files"
else
  echo "  ❌ Sample app is not scaffolded for discovery"
  exit 1
fi

cat > "$NX_APP/src/tools/greet.tool.ts" << 'TOOL'
import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'greet', description: 'Greet someone', inputSchema: { name: z.string() } })
export default class GreetTool extends ToolContext {
  async execute(input: { name: string }) {
    return `Hi, ${input.name}`;
  }
}
TOOL

cd "$TEST_DIR/test-nx-discover"
if npx nx run demo:typecheck --skip-nx-cache && npx nx build demo --skip-nx-cache; then
  echo "  ✅ nx typecheck and build of the discover app succeeded"
else
  echo "  ❌ nx typecheck or build of the discover app failed"
  exit 1
fi

if grep -q "src/tools/greet.tool.ts" "$NX_APP/src/discovered.generated.ts" && [ -f "$NX_APP/dist/node/demo.bundle.js" ]; then
  echo "  ✅ The build registered the new tool and wrote dist/node/demo.bundle.js"
else
  echo "  ❌ The build did not regenerate discovered.generated.ts or write the bundle"
  exit 1
fi

if (cd "$NX_APP" && npx --registry "$VERDACCIO_URL" frontmcp discover --check); then
  echo "  ✅ discovered.generated.ts is up to date"
else
  echo "  ❌ frontmcp discover --check failed"
  exit 1
fi

cd "$TEST_DIR"

echo ""
echo "🎉 All E2E tests passed!"
