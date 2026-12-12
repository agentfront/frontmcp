/**
 * Where the Docker infrastructure of the component rendering tests listens: a Verdaccio registry and an esm.sh that
 * builds from it. The ports can be moved (`UIPACK_E2E_REGISTRY_PORT`, `UIPACK_E2E_ESM_PORT`) when another Verdaccio
 * or esm.sh already holds the defaults.
 */
export const REGISTRY_PORT = process.env['UIPACK_E2E_REGISTRY_PORT'] ?? '14873';
export const ESM_SH_PORT = process.env['UIPACK_E2E_ESM_PORT'] ?? '8088';
// 127.0.0.1: npm tries ::1 first for localhost, where Docker publishes no port
export const REGISTRY_URL = `http://127.0.0.1:${REGISTRY_PORT}`;
export const ESM_SH_URL = `http://localhost:${ESM_SH_PORT}`;
/** The Docker Compose project, so its containers and volumes are told apart from other projects named `docker`. */
export const COMPOSE_PROJECT = 'frontmcp-uipack-e2e';
