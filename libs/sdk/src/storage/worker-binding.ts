import {
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  workerBinding,
  type StorageConfig,
} from '@frontmcp/utils';

/**
 * Why the store `option` names cannot open on this Worker: it lacks the binding, or has another kind of binding under
 * that name. The adapter looks for it on use only.
 */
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
  const bound = workerBinding(binding) as { prepare?: unknown; idFromName?: unknown } | undefined;
  if (typeof (isD1 ? bound?.prepare : bound?.idFromName) === 'function') return undefined;
  const [section, buildOption] = isD1 ? ['[[d1_databases]]', 'd1'] : ['[[durable_objects.bindings]]', 'durableObject'];
  const problem =
    bound === undefined
      ? `the Worker has no binding "${binding}"`
      : `the Worker's binding "${binding}" is of another kind`;
  return (
    `${option}.type is '${type}', but ${problem}. Declare it in wrangler.toml ` +
    `(${section}), or set deployments[].storage.${buildOption} in frontmcp.config so ` +
    '`frontmcp build --target cloudflare` writes it.'
  );
}
