/**
 * Browser Bifurcated Provider: localStorage metadata + IndexedDB content.
 *
 * Convenience factory for the most common browser-side bifurcation pattern:
 *   - Metadata in localStorage (small, JSON, queryable by zodal)
 *   - Content in IndexedDB (larger binary objects, Blob/ArrayBuffer support)
 *
 * The two stores share no transaction, and a failure of either is never passed over: `create` takes back
 * what it wrote, and `delete` deletes the content first, so when that fails the item stays and the call
 * can be repeated. Content left behind would go to a later item with the same id.
 *
 * These are the rules of `createBifurcatedProvider` of `@zodal/store` 0.3. The 0.2 versions this package
 * accepts lack them, so it is not built on it yet.
 *
 * @example
 * ```typescript
 * const provider = createBrowserBifurcatedProvider({
 *   storageKey: 'my-docs',
 *   contentFields: ['attachment'],
 * });
 * ```
 */

import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';

/** Content reference — matches @zodal/core ContentRef (available in >= 0.2.0). */
interface ContentRef {
  readonly _tag: 'ContentRef';
  field: string;
  itemId: string;
  hash?: string;
  url?: string;
  mimeType?: string;
  size?: number;
}
import { contentToWrite } from './content-refs.js';
import { createLocalStorageProvider } from './full.js';
import type { LocalStorageProviderOptions } from './provider.js';
import { createIndexedDBContentProvider } from './indexeddb-content-provider.js';

export interface BrowserBifurcatedOptions {
  /** localStorage key for metadata. */
  storageKey: string;
  /** Content field names. */
  contentFields: string[];
  /** ID field. Default: 'id'. */
  idField?: string;
  /** Fields for text search. Default: all string metadata fields. */
  searchFields?: string[];
  /** IndexedDB database name. Default: 'zodal-content'. */
  dbName?: string;
  /** IndexedDB object store name. Default: 'content'. */
  storeName?: string;
  /** How content fields appear in getList. Default: 'reference'. */
  listStrategy?: 'reference' | 'omit';
  /** What to do when the metadata key holds unreadable text. See `LocalStorageProviderOptions.onCorrupt`. */
  onCorrupt?: LocalStorageProviderOptions['onCorrupt'];
}

/** Wait for all of `tasks`, then reject with the first failure, if any: nothing is still being written by then. */
async function allDone<R>(tasks: Promise<R>[]): Promise<R[]> {
  await Promise.allSettled(tasks);
  return Promise.all(tasks);
}

export function createBrowserBifurcatedProvider<T extends Record<string, any>>(
  options: BrowserBifurcatedOptions,
): DataProvider<T> {
  const {
    storageKey, contentFields, searchFields,
    listStrategy = 'reference',
    idField = 'id',
    dbName = 'zodal-content',
    storeName = 'content',
    onCorrupt,
  } = options;
  const contentSet = new Set(contentFields);

  const metaProvider = createLocalStorageProvider<Record<string, any>>({
    storageKey,
    idField,
    searchFields,
    onCorrupt,
  });

  const contentProvider = createIndexedDBContentProvider<Record<string, any>>({
    contentFields,
    idField,
    dbName,
    storeName,
  });

  function toContentRef(id: string, field: string): ContentRef {
    return { _tag: 'ContentRef', field, itemId: id };
  }

  function applyContentStrategy(item: Record<string, any>): Record<string, any> {
    const result = { ...item };
    for (const field of contentFields) {
      if (listStrategy === 'omit') delete result[field];
      else result[field] = toContentRef(String(item[idField]), field);
    }
    return result;
  }

  function splitFields(data: Record<string, any>): { meta: Record<string, any>; content: Record<string, any> } {
    const meta: Record<string, any> = {};
    const content: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (contentSet.has(key)) content[key] = value;
      else meta[key] = value;
    }
    return { meta, content };
  }

  /**
   * Undo a create whose content failed. Returns the error to throw: `cause`, or what could not be undone
   * too. No item had this id (the metadata provider took the create), so content under it belongs to none.
   */
  async function takeBack(id: string, cause: unknown): Promise<unknown> {
    const undone = await Promise.allSettled([contentProvider.delete(id), metaProvider.delete(id)]);
    const left = ['its content', 'the item'].filter((_, i) => undone[i]!.status === 'rejected');
    if (left.length === 0) return cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    return new Error(`Item ${id} was not created: ${reason}. What was already written could not be deleted again: ${left.join(' and ')}.`, { cause });
  }

  /** The subset of `ids` that name a stored item, each once, in the given order. */
  async function existing(ids: string[]): Promise<string[]> {
    const { data } = await metaProvider.getList({});
    const stored = new Set(data.map(item => String(item[idField])));
    return [...new Set(ids)].filter(id => stored.has(id));
  }

  return {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      const result = await metaProvider.getList(params);
      return {
        data: result.data.map(applyContentStrategy) as T[],
        total: result.total,
      };
    },

    async getOne(id: string): Promise<T> {
      const meta = await metaProvider.getOne(id);
      return applyContentStrategy(meta) as T;
    },

    async create(data: Partial<T>): Promise<T> {
      const { meta, content: given } = splitFields(data as Record<string, any>);
      const content = contentToWrite(given);
      const created = await metaProvider.create(meta);
      const id = String(created[idField]);

      if (Object.keys(content).length > 0) {
        try {
          await contentProvider.create({ ...content, [idField]: id });
        } catch (err) {
          throw await takeBack(id, err);
        }
      }

      return created as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      const { meta, content: given } = splitFields(data as Record<string, any>);
      const content = contentToWrite(given, id);

      let result: Record<string, any>;
      if (Object.keys(meta).length > 0) {
        result = await metaProvider.update(id, meta);
      } else {
        result = await metaProvider.getOne(id);
      }

      if (Object.keys(content).length > 0) {
        await contentProvider.update(id, content);
      }

      return result as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      // Ids with no item are skipped (the DataProvider contract).
      const present = await existing(ids);
      // Before any is written: a reference that belongs to one of the items is refused for the others.
      const { content } = splitFields(data as Record<string, any>);
      for (const id of present) contentToWrite(content, id);
      return allDone(present.map(id => this.update(id, data)));
    },

    async delete(id: string): Promise<void> {
      await contentProvider.delete(id); // first: when it fails the item stays, and can be deleted again
      await metaProvider.delete(id);
    },

    async deleteMany(ids: string[]): Promise<void> {
      // Ids with no item are skipped (the DataProvider contract).
      await allDone((await existing(ids)).map(id => this.delete(id)));
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true, canUpdate: true, canDelete: true,
        canBulkUpdate: true, canBulkDelete: true, canUpsert: false,
        serverSort: false, serverFilter: false, serverSearch: false, serverPagination: false,
        ...({ bifurcated: true, contentFields } as any),
      };
    },

    async getContent(id: string, field: string): Promise<unknown> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      const item = await contentProvider.getOne(id);
      return (item as Record<string, any>)[field];
    },

    async setContent(id: string, field: string, content: unknown): Promise<ContentRef> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      await metaProvider.getOne(id); // no content for an item that does not exist: a later one with this id would get it
      await contentProvider.update(id, contentToWrite({ [field]: content }, id));
      return toContentRef(id, field);
    },
  } as DataProvider<T>;
}
