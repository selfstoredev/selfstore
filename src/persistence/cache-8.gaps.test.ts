import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { indexedDbCache } from './cache';

describe('indexedDbCache.saveFiles rewrites what the name and type say', () => {
	it('keeps a rename of the same bytes across a reopen of the cache', async () => {
		const name = 'cache-rename-test-1';
		const cache = indexedDbCache(name);
		await cache.saveCollections({ notes: [] });
		const blob = new Blob(['same bytes']);
		await cache.saveFiles([{ id: 'f1', name: 'draft.txt', mime: 'text/plain', blob }]);
		// The store hands back the same Blob when only the name and type change.
		await cache.saveFiles([{ id: 'f1', name: 'final.md', mime: 'text/markdown', blob }]);

		const reopened = await indexedDbCache(name).load();
		expect(reopened?.files).toHaveLength(1);
		expect(reopened?.files[0]).toMatchObject({ id: 'f1', name: 'final.md', mime: 'text/markdown' });
	});
});
