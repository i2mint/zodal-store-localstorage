import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { createBrowserBifurcatedProvider, createIndexedDBProvider, createLocalStorageProvider, createMemoryStorage } from '../src/index.js';
import { createLocalStorageProvider as createLite } from '../src/lite.js';

type Row = { id: string; name: string };

/** `isNotFound` of @zodal/store 0.3.0 knows the error by its name (zodal#183). */
describe('a missing item rejects with NotFound', () => {
  const providers = {
    localStorage: () => createLocalStorageProvider<Row>({ storageKey: 'nf', storage: createMemoryStorage() }),
    lite: () => createLite<Row>({ storageKey: 'nf', storage: createMemoryStorage() }),
    IndexedDB: () => createIndexedDBProvider<Row>({ dbName: 'nf', storeName: 'rows' }),
  };
  it.each(Object.entries(providers))('%s: getOne, update, delete', async (_name, make) => {
    const p = make();
    await p.create({ id: '1', name: 'a' });
    const expected = { name: 'NotFound', id: 'x', message: 'Item not found: x' };
    await expect(p.getOne('x')).rejects.toMatchObject(expected);
    await expect(p.update('x', { name: 'b' })).rejects.toMatchObject(expected);
    await expect(p.delete('x')).rejects.toMatchObject(expected);
    expect((await p.getOne('1')).name).toBe('a');
  });

  it('localStorage: getVersioned', async () => {
    await expect(providers.localStorage().getVersioned('x')).rejects.toMatchObject({ name: 'NotFound', id: 'x' });
  });

  it('a corrupt collection is not a missing item', async () => {
    const storage = createMemoryStorage();
    storage.setItem('nf', '{not json');
    const p = createLocalStorageProvider<Row>({ storageKey: 'nf', storage });
    await expect(p.getOne('1')).rejects.toMatchObject({ name: 'CorruptStorageError' });
  });
});
