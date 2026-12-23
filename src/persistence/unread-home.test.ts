/**
 * A home that could not be read is never taken for an empty one: whatever makes
 * the read fail, the store holds its write back until a read succeeded.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createLocalStore, type LocalStore } from './store';
import { memoryCache, type LocalCache } from './cache';
import type { BackupTarget } from './target';
import { importSnapshot, SelfstoreError, type Snapshot } from '../selfstore';

/** A home whose reads can fail while its writes go through. `markers: false`
 *  is a server that exposes no change marker. */
function home({ markers = true } = {}) {
	let remote: Blob | null = null;
	let version = 0;
	let readError: Error | null = null;
	let statFails = false;
	const marker = () => (markers && !statFails && remote ? String(version) : null);
	const target: BackupTarget = {
		kind: 'drive',
		label: 'home',
		async save(b) {
			remote = b;
			version++;
			return markers ? String(version) : null;
		},
		async load() {
			if (readError) throw readError;
			return remote;
		},
		stat: async () => marker(),
		isReady: async () => true,
		reconnect: async () => true,
		async disconnect() {}
	};
	return {
		target,
		get remote() {
			return remote!;
		},
		failReads(e: Error | null) {
			readError = e;
			statFails = e !== null;
		}
	};
}

const open: LocalStore[] = [];
afterEach(() => {
	for (const s of open.splice(0)) s.dispose();
});

function device(
	rows: string[],
	cache: LocalCache = memoryCache(),
	restore?: BackupTarget,
	id = 'unread'
) {
	const app = { collections: { notes: rows.map((id) => ({ id })) } as Snapshot['collections'] };
	const store = createLocalStore({
		app: id,
		schemaVersion: 1,
		multiTab: false,
		gather: () => ({ collections: structuredClone(app.collections), files: [] }),
		apply: (snap) => {
			app.collections = structuredClone(snap.collections);
		},
		cache,
		restoreTarget: async () => restore ?? null,
		logger: { warn() {}, error() {} }
	});
	open.push(store);
	return { store, app, cache };
}

const offline = () => new SelfstoreError('TARGET_UNAVAILABLE', 'read failed');

async function idsIn(blob: Blob, password?: string): Promise<string[]> {
	const { collections } = await importSnapshot(blob, { password });
	return (collections.notes as { id: string }[]).map((r) => r.id).sort();
}

/** A home that already holds the backup of another device. */
async function heldBy(rows: string[], opts?: { markers?: boolean }, password?: string) {
	const shared = home(opts);
	const other = device(rows);
	await other.store.init();
	await other.store.attachTarget(shared.target, { strategy: 'replace-remote', password });
	return { shared, other };
}

describe('a home that cannot be read', () => {
	it('is not written when it is attached, then merged once it answers', async () => {
		const { shared } = await heldBy(['far']);
		shared.failReads(offline());
		const { store, app } = device(['near']);
		await store.init();
		await store.attachTarget(shared.target);

		expect(await idsIn(shared.remote)).toEqual(['far']);
		expect(store.state.status.labelKey).toBe('status.unsent');

		app.collections.notes.push({ id: 'later' });
		await store.flush();
		expect(await idsIn(shared.remote)).toEqual(['far']);

		shared.failReads(null);
		await store.flush();
		await store.syncNow();
		expect(await idsIn(shared.remote)).toEqual(['far', 'later', 'near']);
	});

	it('is not written by a later save when its change marker goes missing', async () => {
		const { shared, other } = await heldBy(['far']);
		const { store, app } = device(['near']);
		await store.init();
		await store.attachTarget(shared.target);
		await other.store.syncNow();
		other.app.collections.notes.push({ id: 'far2' });
		await other.store.flush();

		shared.failReads(offline());
		app.collections.notes.push({ id: 'near2' });
		await store.flush();
		expect(await idsIn(shared.remote)).toContain('far2');

		shared.failReads(null);
		await store.syncNow();
		expect(await idsIn(shared.remote)).toEqual(['far', 'far2', 'near', 'near2']);
	});

	it('is not written after a restart that could not read it', async () => {
		const { shared, other } = await heldBy(['far'], { markers: false });
		const cache = memoryCache();
		const first = device(['near'], cache);
		await first.store.init();
		await first.store.attachTarget(shared.target);
		first.store.dispose();
		await other.store.syncNow();
		other.app.collections.notes.push({ id: 'far2' });
		await other.store.flush();

		shared.failReads(offline());
		const again = device([], cache, shared.target);
		await again.store.init();
		again.app.collections.notes.push({ id: 'near2' });
		await again.store.flush();
		expect(await idsIn(shared.remote)).toContain('far2');
	});

	it('is not re-keyed under a password that was never tried on it', async () => {
		const { shared } = await heldBy(['far'], undefined, 'right-password');
		const { store, app } = device([]);
		await store.init();
		await store.attachTarget(shared.target, { strategy: 'replace-local' });
		expect(store.state.locked).toBe(true);

		shared.failReads(offline());
		await store.unlock('wrong-password');
		app.collections = { notes: [{ id: 'near' }] };
		await store.flush();
		expect(await idsIn(shared.remote, 'right-password')).toEqual(['far']);

		shared.failReads(null);
		await store.syncNow();
		expect(store.state.locked).toBe(true);
		expect(store.state.lastError?.code).toBe('DECRYPT_FAILED');
	});

	it('refuses an encryption change instead of rewriting it unread', async () => {
		const { shared } = await heldBy(['far']);
		shared.failReads(offline());
		const { store } = device(['near']);
		await store.init();
		await store.attachTarget(shared.target);
		await expect(store.setEncryption('a-new-password')).rejects.toMatchObject({
			code: 'TARGET_WRITE_FAILED'
		});
		expect(await idsIn(shared.remote)).toEqual(['far']);
	});

	it('gates when the file is gone rather than retrying for ever', async () => {
		const shared = home();
		const { store, app } = device(['near']);
		await store.init();
		await store.attachTarget(shared.target);
		shared.failReads(new SelfstoreError('TARGET_GONE', 'no longer there'));
		app.collections.notes.push({ id: 'near2' });
		await store.flush();
		expect(store.state.lastError?.code).toBe('TARGET_GONE');
		expect(store.state.status.action).toBe('reconnect');
	});

	it('is refused when its first successful read shows another app wrote it', async () => {
		const shared = home();
		const stranger = createLocalStore({
			app: 'someone-else',
			schemaVersion: 1,
			multiTab: false,
			gather: () => ({ collections: { notes: [{ id: 'theirs' }] }, files: [] }),
			apply: () => {},
			cache: memoryCache()
		});
		open.push(stranger);
		await stranger.init();
		await stranger.attachTarget(shared.target);

		shared.failReads(offline());
		const { store, app } = device(['near']);
		await store.init();
		await store.attachTarget(shared.target);
		shared.failReads(null);
		await store.syncNow();
		expect(store.state.lastError?.code).toBe('FOREIGN_BACKUP');
		expect(app.collections.notes).toEqual([{ id: 'near' }]);
		expect(await idsIn(shared.remote)).toEqual(['theirs']);
	});

	it('stays connected after a restart under a new app id', async () => {
		const { shared } = await heldBy(['far'], { markers: false });
		const cache = memoryCache();
		const first = device(['near'], cache);
		await first.store.init();
		await first.store.attachTarget(shared.target);
		first.store.dispose();

		const renamed = device([], cache, shared.target, 'unread-2');
		await renamed.store.init();
		expect(renamed.store.state.lastError).toBeNull();
		expect(renamed.app.collections.notes).toHaveLength(2);
	});
});
