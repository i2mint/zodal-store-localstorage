/**
 * Content kept in IndexedDB beside localStorage metadata, over `fake-indexeddb`.
 *
 * An item that is read and written back keeps its content: the item's own `ContentRef` in a write means
 * "unchanged", any other is refused, and nothing is written then. A failed content write leaves no item
 * without its content, and a failed content delete keeps the item, so that no later item with the same id
 * gets the content. Also the content contract of `@zodal/store/testing`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { contentContract, type ContractRow } from '@zodal/store/testing';
import { CorruptStorageError, createBrowserBifurcatedProvider, createIndexedDBBlobProvider } from '../src/index.js';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ref = (itemId: string, field = 'body') => ({ _tag: 'ContentRef' as const, field, itemId });
const make = async () => {
  const p = createBrowserBifurcatedProvider<any>({ storageKey: 'docs', contentFields: ['body', 'cover'] });
  await p.create({ id: 'a', title: 'A', body: 'body of a', cover: 'cover of a' });
  await p.create({ id: 'b', title: 'B', body: 'body of b' });
  return p;
};
const titles = async (p: any) => (await p.getList({})).data.map((x: any) => x.title);

/** Make IndexedDB take each write of `value` and then fail to commit it, as a full disk does. */
function failCommitOf(value: unknown) {
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: any, ...args: any[]) {
    const request = (put as any).apply(this, args);
    if (args[0] === value) request.addEventListener('success', () => this.transaction.abort());
    return request;
  });
}
const failDeletes = () =>
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw new Error('delete refused');
  });

describe('browser bifurcated provider: a reference in a write', () => {
  it('an item read, changed and written back keeps its content', async () => {
    const p = await make();
    await p.update('a', { ...(await p.getOne('a')), title: 'Changed' });
    expect((await p.getOne('a')).title).toBe('Changed');
    expect(await p.getContent!('a', 'body')).toBe('body of a');
    expect(await p.getContent!('a', 'cover')).toBe('cover of a');
  });

  it('new content beside an own reference is written', async () => {
    const p = await make();
    await p.update('a', { ...(await p.getOne('a')), body: 'new body' });
    expect(await p.getContent!('a', 'body')).toBe('new body');
    expect(await p.getContent!('a', 'cover')).toBe('cover of a');
  });

  it.each([
    ['another item', ref('b')],
    ['another field', ref('a', 'cover')],
  ])('update refuses a reference to the content of %s, and writes nothing', async (_, foreign) => {
    const p = await make();
    await expect(p.update('a', { title: 'Changed', cover: 'new', body: foreign })).rejects.toThrow(/reference/);
    expect(await titles(p)).toEqual(['A', 'B']);
    expect(await p.getContent!('a', 'body')).toBe('body of a');
    expect(await p.getContent!('a', 'cover')).toBe('cover of a');
  });

  it('updateMany refuses a reference that belongs to one of the items, before any is written', async () => {
    const p = await make();
    await expect(p.updateMany(['a', 'b'], { title: 'Changed', body: ref('a') })).rejects.toThrow(/reference/);
    expect(await titles(p)).toEqual(['A', 'B']);
    expect(await p.getContent!('b', 'body')).toBe('body of b');
  });

  it('create refuses a reference, its own id included, and leaves no item', async () => {
    const p = await make();
    for (const itemId of ['a', 'c']) await expect(p.create({ id: 'c', title: 'C', body: ref(itemId) })).rejects.toThrow(/reference/);
    expect(await titles(p)).toEqual(['A', 'B']);
  });

  it('setContent takes an own reference as "unchanged" and refuses another', async () => {
    const p = await make();
    expect(await p.setContent!('a', 'body', ref('a'))).toEqual(ref('a'));
    await expect(p.setContent!('a', 'body', ref('b'))).rejects.toThrow(/reference/);
    expect(await p.getContent!('a', 'body')).toBe('body of a');
  });
});

describe('browser bifurcated provider: a failure of the content store', () => {
  it('create leaves neither item nor content when a content field cannot be stored', async () => {
    const p = await make();
    failCommitOf('too big');
    await expect(p.create({ id: 'c', title: 'C', cover: 'fits', body: 'too big' })).rejects.toThrow();
    expect(await titles(p)).toEqual(['A', 'B']);
    expect(await p.getContent!('c', 'cover')).toBeUndefined();
    await p.create({ id: 'c', title: 'C', body: 'fits' }); // the id is free again
    expect(await p.getContent!('c', 'body')).toBe('fits');
  });

  it('a failed create leaves content that is already under its id, which it did not write', async () => {
    const p = await make();
    // Another collection in the same database (the default one) has an item with this id.
    const other = createBrowserBifurcatedProvider<any>({ storageKey: 'other', contentFields: ['body'] });
    await expect(other.create({ id: 'a', body: () => 'not storable' })).rejects.toThrow();
    expect(await other.getList({})).toEqual({ data: [], total: 0 });
    failCommitOf('too big');
    await expect(other.create({ id: 'a', body: 'too big' })).rejects.toThrow();
    expect(await p.getContent!('a', 'body')).toBe('body of a');
  });

  it('a delete that finds no item, or cannot read the items, leaves the content', async () => {
    const p = await make();
    const other = createBrowserBifurcatedProvider<any>({ storageKey: 'other', contentFields: ['body'] });
    await expect(other.delete('a')).rejects.toMatchObject({ name: 'NotFound' });
    expect(await p.getContent!('a', 'body')).toBe('body of a');

    const items = localStorage.getItem('docs')!;
    localStorage.setItem('docs', 'not json');
    await expect(p.delete('b')).rejects.toBeInstanceOf(CorruptStorageError);
    localStorage.setItem('docs', items);
    expect(await p.getContent!('b', 'body')).toBe('body of b');
  });

  it('a failed create whose item is already gone gives the reason of the failure', async () => {
    const p = await make();
    failCommitOf('too big');
    const items = localStorage.getItem('docs')!;
    const creating = p.create({ id: 'c', title: 'C', body: 'too big' });
    const failure = creating.catch((error: Error) => error);
    await vi.waitFor(() => expect(localStorage.getItem('docs')).toContain('"C"'));
    localStorage.setItem('docs', items); // deleted in another tab
    expect((await failure as Error).message).not.toMatch(/was created/);
  });

  it('a create, update or delete that was done in part says so', async () => {
    const p = await make();
    failCommitOf('too big');
    await expect(p.update('a', { title: 'Changed', body: 'too big' })).rejects.toThrow(/content \(body\) was not updated, the other fields were/);
    expect(await titles(p)).toEqual(['Changed', 'B']);

    const setItem = Storage.prototype.setItem;
    const failing = (when: (value: string) => boolean) =>
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === 'docs' && when(value)) throw new Error('write refused');
        return setItem.call(this, key, value);
      });
    const undoing = failing((value) => !value.includes('"C"'));
    await expect(p.create({ id: 'c', title: 'C', body: 'too big' })).rejects.toThrow(/Item c was created without its content, and could not be deleted again/);
    undoing.mockRestore();
    failing(() => true);
    await expect(p.delete('b')).rejects.toThrow(/Item b was not deleted, but any content it had was/);
    await expect(p.delete('gone')).rejects.toMatchObject({ name: 'NotFound' });
  });

  it('the error of a write done in part has the reasons, and the name, code and fields of its cause (#21)', async () => {
    const p = await make();
    const root = new Error('disk');
    const refuse = (cause: Error) => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw cause; });
    const failure = (call: Promise<unknown>) => call.then(() => undefined, (error: any) => error);

    const denied = new DOMException('no access', 'SecurityError');
    const first = refuse(denied);
    const domError = await failure(p.delete('b'));
    expect(domError).toMatchObject({ message: 'Item b was not deleted, but any content it had was: no access', name: 'SecurityError', code: 18 });
    expect(domError.cause).toBe(denied);
    first.mockRestore();

    const wrapped = Object.assign(new TypeError('refused'), { status: 507, cause: root });
    const second = refuse(wrapped);
    const error = await failure(p.delete('a'));
    expect(error).toMatchObject({ name: 'TypeError', status: 507 });
    expect(error.cause).toBe(wrapped); // not what is behind it
    second.mockRestore();

    const third = refuse({ message: 'plain', code: 7 } as never); // an object whose message is a field like the others
    expect(await failure(p.delete('a'))).toMatchObject({ message: 'Item a was not deleted, but any content it had was: plain', code: 7 });
    third.mockRestore();

    failCommitOf('too big');
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === 'docs' && !value.includes('"C"')) throw new Error('undo refused');
      return setItem.call(this, key, value);
    });
    expect((await failure(p.create({ id: 'c', title: 'C', body: 'too big' })))?.message).toMatch(/could not be deleted again \(undo refused\): ./);
  });

  it('content without an item goes with the item that is made for it and deleted (#21)', async () => {
    const p = await make();
    await p.create({ id: 'c', title: 'C', body: 'left' });
    localStorage.setItem('docs', JSON.stringify(JSON.parse(localStorage.getItem('docs')!).filter((row: any) => row.id !== 'c')));
    await expect(p.delete('c')).rejects.toMatchObject({ name: 'NotFound' });
    expect(await p.getContent!('c', 'body')).toBe('left');
    await p.create({ id: 'c', title: 'C' });
    await p.delete('c');
    expect(await p.getContent!('c', 'body')).toBeUndefined();
  });

  it('refuses to change the id of an item, whose content would stay behind', async () => {
    const p = await make();
    await expect(p.update('a', { ...(await p.getOne('a')), id: 'c' })).rejects.toThrow(/Cannot change the id/);
    await expect(p.updateMany(['a', 'b'], { id: 'a', title: 'Changed' })).rejects.toThrow(/Cannot change the id/);
    await expect(p.update('a', { id: null, title: 'Changed' })).rejects.toThrow(/Cannot change the id/);
    await expect(p.updateMany(['b'], { id: null, title: 'Changed' })).rejects.toThrow(/Cannot change the id/);
    await expect(p.update('gone', { id: 'x' })).rejects.toMatchObject({ name: 'NotFound' });
    await p.update('a', { id: undefined, title: 'A' });
    expect(await titles(p)).toEqual(['A', 'B']);
  });

  it('works with numeric ids and another id field', async () => {
    const p = createBrowserBifurcatedProvider<any>({ storageKey: 'keyed', idField: 'key', contentFields: ['body'] });
    await p.create({ key: 5, title: 'Five', body: 'body of 5' });
    const item = (await p.getList({})).data[0];
    await p.update(String(item.key), { ...item, title: 'Changed' });
    expect(await titles(p)).toEqual(['Changed']);
    expect(await p.getContent!('5', 'body')).toBe('body of 5');
    await p.deleteMany(['5']);
    expect(await p.getContent!('5', 'body')).toBeUndefined();
  });

  it('update and setContent reject when the content is not committed, and keep what was stored', async () => {
    const p = await make();
    failCommitOf('too big');
    await expect(p.update('a', { cover: 'new', body: 'too big' })).rejects.toThrow();
    await expect(p.setContent!('a', 'body', 'too big')).rejects.toThrow();
    expect(await p.getContent!('a', 'body')).toBe('body of a');
    expect(await p.getContent!('a', 'cover')).toBe('cover of a');
  });

  it('delete keeps the item when its content cannot be deleted, and can be repeated', async () => {
    const p = await make();
    const refused = failDeletes();
    await expect(p.delete('a')).rejects.toThrow('delete refused');
    await expect(p.deleteMany(['a', 'b'])).rejects.toThrow('delete refused');
    expect(await titles(p)).toEqual(['A', 'B']);
    refused.mockRestore();
    await p.deleteMany(['a', 'a', 'b', 'gone']);
    expect(await titles(p)).toEqual([]);
    await p.create({ id: 'a', title: 'Later' });
    expect(await p.getContent!('a', 'body')).toBeUndefined();
  });

  it('setContent stores nothing for an item that does not exist', async () => {
    const p = await make();
    await expect(p.setContent!('c', 'body', 'stray')).rejects.toMatchObject({ name: 'NotFound' });
    await p.create({ id: 'c', title: 'Later' });
    expect(await p.getContent!('c', 'body')).toBeUndefined();
  });

  it('reads, writes and deletes go on after the browser has closed the connection', async () => {
    const p = await make();
    const transaction = IDBDatabase.prototype.transaction;
    let live: any;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: any, ...args: any[]) {
      live = this;
      return (transaction as any).apply(this, args);
    });
    await p.getContent!('a', 'body');
    live.close();
    expect(await p.getContent!('a', 'body')).toBe('body of a');
    live.close();
    await p.update('a', { body: 'new' });
    expect(await p.getContent!('a', 'body')).toBe('new');
    live.close();
    await p.deleteMany(['a', 'b']);
    expect(await titles(p)).toEqual([]);
  });

  it('a database that could not be opened is tried again by the next call', async () => {
    await make();
    const later = createBrowserBifurcatedProvider<any>({ storageKey: 'docs', contentFields: ['body', 'cover'] });
    const refused = vi.spyOn(IDBFactory.prototype, 'open').mockImplementation(() => {
      throw new Error('open refused');
    });
    await expect(later.delete('a')).rejects.toThrow('open refused');
    expect(await titles(later)).toEqual(['A', 'B']);
    refused.mockRestore();
    await later.delete('a');
    expect(await titles(later)).toEqual(['B']);
  });

  it('with no content fields it needs no IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const p = createBrowserBifurcatedProvider<any>({ storageKey: 'plain', contentFields: [] });
    await p.create({ id: 'a', title: 'A' });
    await p.update('a', { title: 'Changed' });
    await p.delete('a');
    expect(await titles(p)).toEqual([]);
  });
});

describe('blob provider: a reference in a write', () => {
  it('leaves the content as it is for its own, and refuses any other', async () => {
    const p = createIndexedDBBlobProvider<any>({ contentFields: ['body', 'cover'] });
    await p.create({ id: 'a', body: 'body of a' });
    await p.create({ id: 'b', body: 'body of b' });
    await p.update('a', { body: ref('a') });
    await expect(p.update('a', { cover: 'new', body: ref('b') })).rejects.toThrow(/reference/);
    await expect(p.updateMany(['a', 'b'], { body: ref('a') })).rejects.toThrow(/reference/);
    await expect(p.create({ id: 'c', cover: 'new', body: ref('c') })).rejects.toThrow(/reference/);
    expect(await p.getOne('a')).toEqual({ id: 'a', body: 'body of a', cover: undefined });
    expect(await p.getOne('b')).toEqual({ id: 'b', body: 'body of b', cover: undefined });
    expect(await p.getOne('c')).toEqual({ id: 'c', body: undefined, cover: undefined });
  });
});

let made = 0;
vi.stubGlobal('indexedDB', new IDBFactory()); // for the probe the kit makes before any test runs
const cases = await contentContract({
  make: async (seed) => {
    const p = createBrowserBifurcatedProvider<ContractRow>({ storageKey: `contract-${++made}`, dbName: `contract-${made}`, contentFields: ['body'] });
    for (const row of seed) await p.create(row);
    return p;
  },
});
describe('browser bifurcated provider: content contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});
