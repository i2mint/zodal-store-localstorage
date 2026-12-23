/**
 * IndexedDB Content Provider: Browser-side content storage.
 *
 * Stores content (Blob, ArrayBuffer, strings) in IndexedDB.
 * Designed as the content side of a browser bifurcation pair:
 *   - localStorage or IndexedDB for metadata (small, structured)
 *   - IndexedDB for content (larger binary objects, up to hundreds of MB)
 *
 * Each item's content is stored as entries in an IndexedDB object store,
 * keyed by `{id}/{field}`.
 */

import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { contentToWrite } from './content-refs.js';

export interface IndexedDBContentOptions {
  /** IndexedDB database name. Default: 'zodal-content'. */
  dbName?: string;
  /** Object store name. Default: 'content'. */
  storeName?: string;
  /** Content field names. */
  contentFields: string[];
  /** ID field. Default: 'id'. */
  idField?: string;
}

function openDB(dbName: string, storeName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbGet(db: IDBDatabase, storeName: string, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Write in one transaction: all of it is kept, or none. Resolves when it is committed, not when the store
 * has taken the requests: a full disk fails the commit.
 */
function idbWrite(db: IDBDatabase, storeName: string, write: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    try {
      write(tx.objectStore(storeName));
    } catch (err) {
      reject(err); // a value that cannot be stored, for one: keep nothing of the others
      tx.abort();
    }
  });
}

/**
 * Create a content-only DataProvider backed by IndexedDB.
 *
 * This is a specialized provider for content fields. It implements
 * the DataProvider interface minimally — getList returns empty,
 * getOne returns content fields only. Designed to be composed via
 * createBifurcatedProvider() with a metadata provider.
 *
 * For a ready-made browser bifurcation, use createBrowserBifurcatedProvider().
 */
export function createIndexedDBContentProvider<T extends Record<string, any>>(
  options: IndexedDBContentOptions,
): DataProvider<T> {
  const {
    contentFields,
    dbName = 'zodal-content',
    storeName = 'content',
    idField = 'id',
  } = options;
  const contentSet = new Set(contentFields);
  let dbPromise: Promise<IDBDatabase> | null = null;

  function getDB(): Promise<IDBDatabase> {
    if (!dbPromise) {
      const opening = openDB(dbName, storeName);
      dbPromise = opening;
      opening.catch(() => forget(opening)); // the next call tries again
    }
    return dbPromise;
  }

  function forget(connection: Promise<IDBDatabase>): void {
    if (dbPromise === connection) dbPromise = null;
  }

  /** Run `use`; when the browser has closed the connection (phones do), once more on a new one. */
  async function onDB<R>(use: (db: IDBDatabase) => Promise<R>): Promise<R> {
    const connection = getDB();
    try {
      return await use(await connection);
    } catch (err) {
      if ((err as { name?: unknown } | null)?.name !== 'InvalidStateError') throw err;
      forget(connection);
      return use(await getDB());
    }
  }

  function contentKey(id: string, field: string): string {
    return `${id}/${field}`;
  }

  /** Store the content fields among `data` (`isNew`: for a new item, which has no content of its own yet). */
  async function putFields(id: string, data: Record<string, any>, isNew = false): Promise<void> {
    const fields = Object.entries(fieldsToWrite(data, isNew ? undefined : id));
    if (fields.length === 0) return;
    await onDB((db) => idbWrite(db, storeName, (store) => {
      for (const [field, value] of fields) store.put(value, contentKey(id, field));
    }));
  }

  /** The content fields among `data` to store. Throws for a reference to other content. */
  function fieldsToWrite(data: Record<string, any>, id?: string): Record<string, unknown> {
    const given = Object.entries(data).filter(([key, value]) => contentSet.has(key) && value !== undefined);
    return contentToWrite(Object.fromEntries(given), id);
  }

  return {
    async getList(): Promise<GetListResult<T>> {
      // Content-only provider — metadata provider handles listing
      return { data: [], total: 0 };
    },

    async getOne(id: string): Promise<T> {
      const result: Record<string, any> = { [idField]: id };
      for (const field of contentFields) {
        result[field] = await onDB((db) => idbGet(db, storeName, contentKey(id, field)));
      }
      return result as T;
    },

    async create(data: Partial<T>): Promise<T> {
      const id = String((data as any)[idField]);
      await putFields(id, data, true);
      return { [idField]: id } as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      await putFields(id, data);
      return { [idField]: id } as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      for (const id of ids) fieldsToWrite(data, id); // before any is written
      return Promise.all(ids.map(id => this.update(id, data)));
    },

    async delete(id: string): Promise<void> {
      if (contentFields.length === 0) return;
      await onDB((db) => idbWrite(db, storeName, (store) => {
        for (const field of contentFields) store.delete(contentKey(id, field));
      }));
    },

    async deleteMany(ids: string[]): Promise<void> {
      await Promise.all(ids.map(id => this.delete(id)));
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true, canUpdate: true, canDelete: true,
        canBulkUpdate: true, canBulkDelete: true, canUpsert: false,
        serverSort: false, serverFilter: false, serverSearch: false, serverPagination: false,
      };
    },
  };
}
