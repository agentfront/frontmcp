/** Preloaded into a build: writes down each `JWT_SECRET` that the build gives itself, and `''` when it takes it away. */
const { appendFileSync } = require('node:fs');

const record = (value) => appendFileSync(process.env.RECORDED_SECRETS_FILE, `${value}\n`);

process.env = new Proxy(process.env, {
  set(env, name, value) {
    if (name === 'JWT_SECRET') record(value);
    env[name] = value;
    return true;
  },
  deleteProperty(env, name) {
    if (name === 'JWT_SECRET' && name in env) record('');
    return delete env[name];
  },
});
