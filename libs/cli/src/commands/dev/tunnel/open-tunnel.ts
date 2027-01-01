import { ngrokProvider } from './ngrok.provider';
import { TunnelSetupError, withSecretsNamed, type DevTunnel, type TunnelProvider } from './tunnel';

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

/**
 * Open the tunnel `--tunnel` asks for, to the dev server's port. Whatever fails in the provider, here or in `close()`,
 * is a {@link TunnelSetupError} with the provider's reason, which names the provider's credentials without their values.
 */
export async function openDevTunnel(
  choice: string | true,
  options: { port: number; domain?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<DevTunnel> {
  const provider = tunnelProvider(choice, env);
  const failure = (action: string, error: unknown): TunnelSetupError => {
    const reason = error instanceof Error ? error.message : String(error);
    const message = error instanceof TunnelSetupError ? reason : `${provider.name} could not ${action}: ${reason}`;
    return new TunnelSetupError(withSecretsNamed(message, provider.secretEnv, env));
  };
  let tunnel: DevTunnel;
  try {
    tunnel = await provider.open(options);
  } catch (error) {
    throw failure('open the tunnel', error);
  }
  return {
    url: tunnel.url,
    close: async () => {
      try {
        await tunnel.close();
      } catch (error) {
        throw failure('close the tunnel', error);
      }
    },
  };
}
