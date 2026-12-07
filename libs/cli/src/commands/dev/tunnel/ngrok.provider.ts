import { createRequire } from 'module';
import * as path from 'path';

import { TunnelSetupError, type DevTunnel, type TunnelProvider } from './tunnel';

/** The part of `@ngrok/ngrok` the provider uses. */
interface NgrokModule {
  forward(options: { addr: number; authtoken_from_env: boolean; domain?: string }): Promise<NgrokListener>;
}

interface NgrokListener {
  url(): string | null;
  close(): Promise<void>;
}

const NGROK_PACKAGE = '@ngrok/ngrok';

/** `@ngrok/ngrok` as the project installed it, else as the CLI can reach it. */
async function loadNgrok(projectRoot: string): Promise<NgrokModule> {
  try {
    let loaded: NgrokModule & { default?: NgrokModule };
    try {
      loaded = createRequire(path.join(projectRoot, 'package.json'))(NGROK_PACKAGE);
    } catch {
      loaded = (await import(NGROK_PACKAGE)) as NgrokModule & { default?: NgrokModule };
    }
    return typeof loaded.forward === 'function' ? loaded : (loaded.default as NgrokModule);
  } catch {
    throw new TunnelSetupError(
      `--tunnel uses ngrok, which is not installed. Install it in your project: npm install --save-dev ${NGROK_PACKAGE}`,
    );
  }
}

/**
 * ngrok, in process through `@ngrok/ngrok`: no binary to install, and each developer's own account. The auth token is
 * read from `NGROK_AUTHTOKEN` by ngrok itself; a reserved domain (`--tunnel-domain` or `NGROK_DOMAIN`) keeps the URL
 * the same across restarts, so a connector added in a client keeps working.
 */
export function ngrokProvider(env: NodeJS.ProcessEnv = process.env, projectRoot = process.cwd()): TunnelProvider {
  return {
    name: 'ngrok',
    async open({ port, domain }): Promise<DevTunnel> {
      if (!env['NGROK_AUTHTOKEN']) {
        throw new TunnelSetupError(
          '--tunnel needs an ngrok auth token in NGROK_AUTHTOKEN. Copy yours from ' +
            'https://dashboard.ngrok.com/get-started/your-authtoken into .env.local (never commit it).',
        );
      }
      const ngrok = await loadNgrok(projectRoot);
      let listener: NgrokListener;
      try {
        listener = await ngrok.forward({ addr: port, authtoken_from_env: true, domain: domain ?? env['NGROK_DOMAIN'] });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new TunnelSetupError(`ngrok could not open the tunnel: ${reason}`);
      }
      const url = listener.url();
      if (!url) {
        await listener.close();
        throw new TunnelSetupError('ngrok opened the tunnel without a public URL');
      }
      return { url, close: () => listener.close() };
    },
  };
}
