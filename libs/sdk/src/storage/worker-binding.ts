import {
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  workerBinding,
  type StorageConfig,
} from '@frontmcp/utils';

/** Why the store `option` names cannot open on this Worker: it lacks the binding. The adapter looks for it on use only. */
export function missingWorkerBinding(
  option: string,
  { type, cloudflareD1, cloudflareDurableObject }: StorageConfig,
): string | undefined {
  const isD1 = type === 'cloudflare-d1';
  if (!isD1 && type !== 'cloudflare-durable-object') return undefined;
  if (isD1 ? cloudflareD1?.database : cloudflareDurableObject?.namespace) return undefined;
  const binding = isD1
    ? (cloudflareD1?.binding ?? DEFAULT_D1_BINDING)
    : (cloudflareDurableObject?.binding ?? DEFAULT_DURABLE_OBJECT_STORE_BINDING);
  if (workerBinding(binding) !== undefined) return undefined;
  const [section, buildOption] = isD1 ? ['[[d1_databases]]', 'd1'] : ['[[durable_objects.bindings]]', 'durableObject'];
  return (
    `${option}.type is '${type}', but the Worker has no binding "${binding}". Declare it in wrangler.toml ` +
    `(${section}), or set deployments[].storage.${buildOption} in frontmcp.config so ` +
    '`frontmcp build --target cloudflare` writes it.'
  );
}
