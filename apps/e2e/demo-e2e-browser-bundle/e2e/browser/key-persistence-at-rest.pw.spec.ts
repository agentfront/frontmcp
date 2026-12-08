/**
 * In a real browser, createKeyPersistence() keeps its key records in IndexedDB encrypted at rest, under a
 * non-extractable key kept in IndexedDB, and moves the clear-text records 1.x wrote (#1691).
 */
import { expect, test, type Page } from '@playwright/test';

interface StoredRecord {
  k: string;
  v: string;
  _enc?: { alg: string };
}

interface AtRest {
  records: StoredRecord[];
  keptKeys: Array<{ type: string; extractable: boolean; algorithm: string }>;
}

async function openPage(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="summary"]');
}

/** What the page's IndexedDB holds: the key records as stored, and the kept keys. */
function readAtRest(page: Page): Promise<AtRest> {
  return page.evaluate(async () => {
    const all = (databaseName: string, storeName: string) =>
      new Promise<unknown[]>((resolve, reject) => {
        const open = indexedDB.open(databaseName);
        open.onsuccess = () => {
          const database = open.result;
          if (!database.objectStoreNames.contains(storeName)) {
            database.close();
            resolve([]);
            return;
          }
          const request = database.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          request.onsuccess = () => {
            database.close();
            resolve(request.result);
          };
          request.onerror = () => reject(request.error);
        };
        open.onerror = () => reject(open.error);
      });
    const keptKeys = (await all('frontmcp-key-persistence', 'local-storage-keys')) as CryptoKey[];
    return {
      records: (await all('frontmcp', 'kv')) as StoredRecord[],
      keptKeys: keptKeys.map((key) => ({
        type: key.constructor.name,
        extractable: key.extractable,
        algorithm: key.algorithm.name,
      })),
    };
  });
}

/** A key record as 1.x stored it in IndexedDB: the key data as clear JSON under `frontmcp:keys:`. */
function writePlainRecord(page: Page, secret: Record<string, unknown>): Promise<void> {
  return page.evaluate(
    (record) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('frontmcp', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('kv', { keyPath: 'k' });
        open.onsuccess = () => {
          const put = open.result.transaction('kv', 'readwrite').objectStore('kv').put(record);
          put.onsuccess = () => {
            open.result.close();
            resolve();
          };
          put.onerror = () => reject(put.error);
        };
        open.onerror = () => reject(open.error);
      }),
    { k: `frontmcp:keys:${secret['kid']}`, v: JSON.stringify(secret, null, 2) },
  );
}

/** Opens createKeyPersistence() in the page and returns the secret `kid` reads as, creating it when `create` is set. */
function secretInPage(
  page: Page,
  kid: string,
  create: boolean,
  type = 'auto',
): Promise<Record<string, unknown> | null> {
  return page.evaluate(
    async ({ kid, create, type }) => {
      const { createKeyPersistence } = (window as unknown as Record<string, unknown>).__KEY_PERSISTENCE__ as {
        createKeyPersistence: (options?: Record<string, unknown>) => Promise<{
          getSecret(kid: string): Promise<Record<string, unknown> | null>;
          getOrCreateSecret(kid: string): Promise<Record<string, unknown>>;
        }>;
      };
      const keys = await createKeyPersistence({ type, enableCache: false });
      return create ? keys.getOrCreateSecret(kid) : keys.getSecret(kid);
    },
    { kid, create, type },
  );
}

test.describe('key records in a real browser IndexedDB', () => {
  test('are encrypted at rest under a non-extractable kept key, and read back after a reload', async ({ page }) => {
    await openPage(page);
    const secret = await secretInPage(page, 'session', true);

    const atRest = await readAtRest(page);
    expect(atRest.records).toHaveLength(1);
    expect(atRest.records[0]).toMatchObject({ k: 'frontmcp:keys-v2:session', v: '', _enc: { alg: 'A256GCM' } });
    expect(JSON.stringify(atRest.records)).not.toContain(String(secret?.['secret']));
    expect(atRest.keptKeys).toEqual([{ type: 'CryptoKey', extractable: false, algorithm: 'AES-GCM' }]);

    await page.reload();
    await page.waitForSelector('[data-testid="summary"]');
    expect(await secretInPage(page, 'session', false)).toEqual(secret);
  });

  test('moves the clear-text records 1.x wrote: encrypted once, then deleted', async ({ page }) => {
    await openPage(page);
    const legacy = (await secretInPage(page, 'legacy', true, 'memory')) as Record<string, unknown>;
    await writePlainRecord(page, legacy);

    expect(await secretInPage(page, 'legacy', false)).toEqual(legacy);

    const atRest = await readAtRest(page);
    expect(atRest.records.map((record) => record.k)).toEqual(['frontmcp:keys-v2:legacy']);
    expect(atRest.records[0]._enc).toMatchObject({ alg: 'A256GCM' });
    expect(JSON.stringify(atRest.records)).not.toContain(String(legacy['secret']));
  });
});
