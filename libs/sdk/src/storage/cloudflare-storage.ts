/** The Cloudflare stores that see every write and change a key in one step, as a shared store needs. */
export const CLOUDFLARE_STORAGE = ['cloudflare-d1', 'cloudflare-durable-object'] as const;

export type CloudflareStorageType = (typeof CLOUDFLARE_STORAGE)[number];

export function isCloudflareStorage(type: string | undefined): type is CloudflareStorageType {
  return CLOUDFLARE_STORAGE.includes(type as CloudflareStorageType);
}
