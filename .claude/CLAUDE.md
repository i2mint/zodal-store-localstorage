# zodal-store-localstorage — Agent Guide

A zodal DataProvider adapter for browser localStorage.

## What This Is

This package implements `DataProvider<T>` from `@zodal/store`, storing items as a JSON array in browser localStorage. All query operations are client-side.

- Client-side query through `applyQuery()` from `@zodal/store`
- `create` with an existing id rejects; `upsert` overwrites
- `createBrowserBifurcatedProvider` delegates listing to the localStorage provider; its bulk update/delete skip missing ids. It treats references and failures as `createBifurcatedProvider` of `@zodal/store` does from 0.3 on, with its own code, because the 0.2 versions this package accepts do not: build it on that provider once 0.2 is no longer accepted
- Every write of content goes through `contentToWrite` (`src/content-refs.ts`), before anything is written: an item's own `ContentRef` is left out, any other is refused
- `src/descriptor.ts` exports a provider descriptor per menu entry (`descriptor` = `localStorage`, `browserBifurcatedDescriptor` = `browserBifurcated`, `indexedDBDescriptor` = `indexedDB` (records), `indexedDBBlobDescriptor` = `indexedDBBlob`; the `./lite` entry has none (a descriptor would pull zod into the byte budget); `createIndexedDBContentProvider` has none, being the blob provider with other defaults), built with `defineProviderDescriptor` from `@zodal/store/descriptor`. `supports()` probes a real localStorage write / an `indexedDB` factory. Keep each options schema in step with its factory's options (validation strips undeclared keys); `create` imports the provider module lazily

## Skills

Before making changes, read the zodal store adapter skill for patterns and conventions:
- **Store adapter guide**: https://github.com/i2mint/zodal/tree/main/.claude/skills/zodal-store-adapter
- **zodal architecture**: https://github.com/i2mint/zodal/tree/main/docs/architecture.md

## Build & Test

```bash
pnpm install
pnpm build
pnpm test
```

`tests/contract.test.ts` runs the shared `@zodal/store/testing` conformance kit against the localStorage provider and the browser bifurcated provider with no content fields, and against the IndexedDB records provider over `fake-indexeddb`. `tests/content.test.ts` covers content in IndexedDB (references in a write, failed writes and deletes) and runs the content contract. `tests/descriptor.test.ts` runs the kit again through `createFromDescriptor`, and checks `supports()`, validation errors, secret/live paths, described vs. reported capabilities, and `bifurcatedDescriptor` composition.
