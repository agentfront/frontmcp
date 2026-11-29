// The security specs of a project are in the private submodule `security-tests` (see SECURITY-TESTS.md)
const { existsSync } = require('node:fs');
const { join } = require('node:path');

/** A project's Jest roots: its own folder, and its security specs where the submodule is checked out. */
module.exports = function rootsWithSecuritySpecs(projectDirectory, name) {
  const securitySpecs = join(__dirname, 'security-tests', 'specs', name);
  return existsSync(securitySpecs) ? [projectDirectory, securitySpecs] : [projectDirectory];
};
