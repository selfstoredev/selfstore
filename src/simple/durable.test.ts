/**
 * A write that was awaited is on the device: the page can close before the
 * debounced save, and the next start still finds it. "Closing" is dispose()
 * with no flush, over a real IndexedDB cache.
 */

import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexedDbCache, memoryCache, type LocalCache } from '../persistence/cache';
import type { BackupTarget } from '../persistence/target';
import { selfstore, type SimpleOptions, type SimpleStore } from './simple';

const open: SimpleStore[] = [];
afterEach(() => {
	for (const s of open.splice(0)) s.dispose();
	vi.restoreAllMocks();
});

const NEVER = 3_600_000;

async function start(cache: LocalCache, options: SimpleOptions = {}) {
	const store = await selfstore('durable', {
		cache,
		debounceMs: NEVER,
		multiTab: false,
		...options
	});
	open.push(store);
	return store;
}

let seq = 0;
/** One browser profile: each call opens the database again, as a page does. */
const profile = () => {
	const name = `durable-${++seq}`;
	return () => indexedDbCache(name);
};

const ids = (store: SimpleStore, collection = 'notes') =>
	store
		.all(collection)
		.map((r) => r.id)
		.sort();

/** What an earlier version of the library does with the same database. */
const withoutJournal = (cache: LocalCache): LocalCache => ({ ...cache, journal: undefined });

function home() {
	let blob: Blob | null = null;
	let version = 0;
	const target: BackupTarget = {
		kind: 'mem',
		label: 'mem',
		save: async (b) => {
			blob = b;
			return String(++version);
		},
		load: async () => blob,
		stat: async () => (blob ? String(version) : null),
		isReady: async () => true,
		reconnect: async () => true,
		disconnect: async () => {}
	};
	return target;
}

describe('an awaited write outlives the page', () => {
	it('from the very first one, before any save ever ran', async () => {
		const db = profile();
		(await start(db())).put('notes', { id: 'a', text: 'typed' });
		const store = await start(db());
		await store.put('notes', { id: 'b' });
		store.dispose();
		expect((await start(db())).get('notes', 'b')).toEqual({ id: 'b' });
	});

	it('whatever the write: put, putAll, remove, clear and files', async () => {
		const db = profile();
		const first = await start(db());
		await first.putAll('notes', [{ id: 'a', n: 1 }, { id: 'b' }]);
		await first.putAll('tags', [{ id: 't1' }, { id: 't2' }]);
		await first.putFile({ id: 'f1', bytes: new Uint8Array([1, 2, 3]) });
		await first.flush();

		await first.put('notes', { id: 'a', n: 2 });
		await first.put('notes', { id: 'a', n: 3 });
		await first.remove('notes', 'b');
		await first.clear('tags');
		await first.removeFile('f1');
		const body = new Uint8Array([9, 8, 7, 6]);
		await first.putFile({ id: 'f2', name: 'x.bin', mime: 'a/b', bytes: body });
		first.dispose();

		const again = await start(db());
		expect(again.all('notes')).toEqual([{ id: 'a', n: 3 }]);
		expect(again.all('tags')).toEqual([]);
		expect(again.allFiles()).toEqual([{ id: 'f2', name: 'x.bin', mime: 'a/b', bytes: body }]);
	});

	it('an import included', async () => {
		const db = profile();
		const source = await start(profile()());
		await source.put('notes', { id: 'imported' });
		const file = await source.exportBackup();

		const first = await start(db());
		await first.put('notes', { id: 'old' });
		await first.flush();
		await first.importBackup(file);
		first.dispose();
		expect(ids(await start(db()))).toEqual(['imported']);
	});

	it('and is dropped from the journal once a save holds it', async () => {
		const db = profile();
		const cache = db();
		const store = await start(cache);
		await store.put('notes', { id: 'a' });
		expect(await cache.journal!.read()).toHaveLength(1);
		await store.flush();
		expect(await cache.journal!.read()).toEqual([]);

		await store.put('notes', { id: 'b' });
		store.dispose();
		const next = db();
		const again = await start(next);
		await vi.waitFor(async () => expect(await next.journal!.read()).toEqual([]));
		expect(ids(again)).toEqual(['a', 'b']);
		expect((await next.load())!.collections.notes).toHaveLength(2);
	});

	it('is written once per edit, and never rewrites the snapshot', async () => {
		const cache = memoryCache();
		const store = await start(cache);
		const snapshot = vi.spyOn(cache, 'saveCollections');
		const append = vi.spyOn(cache.journal!, 'append');
		for (let i = 0; i < 20; i++) await store.put('notes', { id: 'draft', text: 'x'.repeat(i) });
		expect(snapshot).not.toHaveBeenCalled();
		expect(append).toHaveBeenCalledTimes(20);
		append.mockClear();
		await Promise.all(Array.from({ length: 200 }, (_, i) => store.put('notes', { id: `n${i}` })));
		expect(append.mock.calls.length).toBeLessThan(5);
	});
});

describe('what the journal must not bring back', () => {
	it('an edit made since by a version of the library that ignores the journal', async () => {
		const db = profile();
		const first = await start(db());
		await first.putAll('notes', [{ id: 'a', v: 0 }, { id: 'b' }]);
		await first.flush();
		await first.put('notes', { id: 'a', v: 1 });
		await first.put('notes', { id: 'c' });
		first.dispose();

		await new Promise((r) => setTimeout(r, 5));
		const older = await start(withoutJournal(db()));
		expect(older.get('notes', 'a')).toEqual({ id: 'a', v: 0 });
		await older.put('notes', { id: 'a', v: 2 });
		await older.flush();
		older.dispose();

		const again = await start(db());
		expect(again.get('notes', 'a')).toEqual({ id: 'a', v: 2 });
		expect(ids(again)).toEqual(['a', 'b', 'c']);
	});

	it('anything after forget(), written by this tab or by another', async () => {
		const db = profile();
		const first = await start(db());
		const other = await start(db());
		await other.put('notes', { id: 'other' });
		await first.put('notes', { id: 'mine' });
		void first.put('notes', { id: 'still being written' });
		await first.advanced.forget();
		first.dispose();
		other.dispose();
		expect(ids(await start(db()))).toEqual([]);
	});

	it('an edit undone before the save', async () => {
		const db = profile();
		const first = await start(db());
		await first.connectTarget(home());
		await first.put('notes', { id: 'a' });
		await first.flush();
		await first.put('notes', { id: 'b' });
		await first.remove('notes', 'b');
		await first.flush();
		first.dispose();
		const cache = db();
		expect(await cache.journal!.read()).toEqual([]);
		expect(ids(await start(cache))).toEqual(['a']);
	});

	it('the edit of a home that was left for a blank one', async () => {
		const db = profile();
		const first = await start(db());
		await first.put('notes', { id: 'left' });
		await first.advanced.attachTarget(home(), { strategy: 'replace-remote', wipe: true });
		first.dispose();
		expect(ids(await start(db()))).toEqual([]);
	});
});

describe('the journal and everything around it', () => {
	it('two tabs: each keeps its own unsaved edits, and the later one wins', async () => {
		const db = profile();
		const a = await start(db());
		const b = await start(db());
		await a.put('notes', { id: 'from-a' });
		await a.put('notes', { id: 'both', by: 'a' });
		await new Promise((r) => setTimeout(r, 5));
		await b.put('notes', { id: 'from-b' });
		await b.put('notes', { id: 'both', by: 'b' });
		await b.flush();
		a.dispose();
		b.dispose();
		const again = await start(db());
		expect(ids(again)).toEqual(['both', 'from-a', 'from-b']);
		expect(again.get('notes', 'both')).toEqual({ id: 'both', by: 'b' });
	});

	it('recovered edits reach the destination and other devices at the next start', async () => {
		const db = profile();
		const target = home();
		const restored = { ...target, kind: 'file' };
		const first = await start(db());
		await first.put('notes', { id: 'a' });
		await first.connectTarget(restored);
		await first.put('notes', { id: 'b' });
		first.dispose();

		const again = await start(db());
		await again.connectTarget(restored);
		const other = await start(profile()());
		await other.connectTarget(restored);
		expect(ids(other)).toEqual(['a', 'b']);
	});

	it('a damaged record costs its own edits, never the start', async () => {
		const db = profile();
		const cache = db();
		const first = await start(cache);
		await first.put('notes', { id: 'saved' });
		await first.flush();
		await first.put('notes', { id: 'kept' });
		first.dispose();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { openDB } = await import('idb');
		const raw = await openDB(`durable-${seq}`);
		await raw.put('kv', { nonsense: true }, 'j:0');
		await raw.put('kv', { __enc: 1, iv: new ArrayBuffer(12), ct: new ArrayBuffer(40) }, 'j:1');
		raw.close();

		const next = db();
		expect(ids(await start(next))).toEqual(['kept', 'saved']);
		expect(warn).toHaveBeenCalled();
		await vi.waitFor(async () => expect(await next.journal!.read()).toEqual([]));
	});

	it('is sealed like the rest: no value nor name in the clear', async () => {
		const store = await start(profile()());
		await store.put('secrets', { id: 'an-id', text: 'a-value' });
		await store.putFile({ id: 'file-id', name: 'a-name', bytes: new Uint8Array([1]) });
		const { openDB } = await import('idb');
		const raw = await openDB(`durable-${seq}`);
		const rows = (await raw.getAllKeys('kv')).filter((k) => String(k).startsWith('j:'));
		expect(rows.length).toBeGreaterThan(0);
		for (const k of rows) {
			const { ct } = (await raw.get('kv', k)) as { ct: ArrayBuffer };
			expect(`${String(k)}${new TextDecoder().decode(ct)}`).not.toMatch(
				/secrets|an-id|a-value|file-id|a-name/
			);
		}
		raw.close();
	});

	it('follows a change of the cache secret', async () => {
		const db = `durable-${++seq}`;
		const secret = () =>
			crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
		const [before, after] = [await secret(), await secret()];
		const cache = indexedDbCache(db, { lock: true });
		const store = await start(cache, { cacheLock: async () => before });
		await store.put('notes', { id: 'saved' });
		await store.flush();
		await store.put('notes', { id: 'pending' });
		await cache.reseal(after);
		store.dispose();
		const again = await start(indexedDbCache(db, { lock: true }), { cacheLock: async () => after });
		expect(ids(again)).toEqual(['pending', 'saved']);
	});

	it('edits written on both sides of a schema change', async () => {
		const db = profile();
		const migrate: SimpleOptions['migrate'] = (_from, snap) => ({
			...snap,
			collections: {
				...snap.collections,
				notes: snap.collections.notes.map((n) => ({ ...(n as object), v: 2 }))
			}
		});
		const v1 = await start(db());
		await v1.put('notes', { id: 'saved' });
		await v1.flush();
		await v1.put('notes', { id: 'pending' });
		v1.dispose();
		const cache = db();
		vi.spyOn(cache, 'saveCollections').mockRejectedValue(new Error('full'));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const v2 = await start(cache, { schema: 2, migrate });
		await v2.put('notes', { id: 'new', v: 'native' });
		v2.dispose();
		const again = await start(db(), { schema: 2, migrate });
		expect([...again.all('notes')].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))).toEqual([
			{ id: 'new', v: 'native' },
			{ id: 'pending', v: 2 },
			{ id: 'saved', v: 2 }
		]);
	});

	it('writes nothing while the store is ephemeral', async () => {
		const cache = profile()();
		const store = await start(cache);
		store.advanced.setEphemeral();
		await store.put('notes', { id: 'a' });
		expect(await cache.journal!.read()).toEqual([]);
	});

	it('a refused write rejects for whoever awaits it, and the next one carries it', async () => {
		const cache = memoryCache();
		const store = await start(cache);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const append = vi.spyOn(cache.journal!, 'append');
		append.mockRejectedValueOnce(new Error('quota'));
		await expect(store.put('notes', { id: 'a' })).rejects.toThrow('quota');
		expect(ids(store)).toEqual(['a']); // kept in memory, the save still tries
		append.mockRejectedValueOnce(new Error('quota'));
		void store.put('notes', { id: 'b' }); // unawaited: silent, as before
		await store.put('notes', { id: 'c' });
		store.dispose();
		expect(ids(await start(cache))).toEqual(['a', 'b', 'c']);
	});
});
