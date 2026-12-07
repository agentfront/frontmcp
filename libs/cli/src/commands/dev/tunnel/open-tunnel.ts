import { ngrokProvider } from './ngrok.provider';
import { TunnelSetupError, type DevTunnel, type TunnelProvider } from './tunnel';

const PROVIDERS: Record<string, (env: NodeJS.ProcessEnv) => TunnelProvider> = {
  ngrok: ngrokProvider,
};

/** The provider `--tunnel` names; `true` (the flag alone) is ngrok. */
export function tunnelProvider(choice: string | true, env: NodeJS.ProcessEnv = process.env): TunnelProvider {
  const name = choice === true ? 'ngrok' : choice;
  const create = PROVIDERS[name];
  if (!create) {
    throw new TunnelSetupError(`Unknown tunnel provider "${name}". Available: ${Object.keys(PROVIDERS).join(', ')}`);
  }
  return create(env);
}

/** Open the tunnel `--tunnel` asks for, to the dev server's port. */
export function openDevTunnel(
  choice: string | true,
  options: { port: number; domain?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<DevTunnel> {
  return tunnelProvider(choice, env).open(options);
}
