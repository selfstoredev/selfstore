/**
 * An edit made while the destination is unreachable lives in the local cache
 * alone. Undoing it before the push lands brings the content back to what the
 * remote already holds: the save must still rewrite the cache, or the next
 * start reads the undone edit back from it.
 */

import { describe, it, expect } from 'vitest';
import { selfstore } from '../simple/simple';
import { memoryCache } from './cache';
import type { BackupTarget } from './target';

function destination(): { target: BackupTarget; online: (on: boolean) => void } {
	let reachable = true;
	let held: Blob | null = null;
	return {
		target: {
			kind: 'offline-bench',
			label: 'offline-bench',
			async save(b) {
				held = b;
				return null;
			},
			async load() {
				return held;
			},
			async isReady() {
				return reachable;
			},
			async reconnect() {
				return reachable;
			},
			async disconnect() {}
		},
		online: (on) => (reachable = on)
	};
}

describe('an offline edit undone before it is pushed', () => {
	it('leaves the cache with the content the user went back to', async () => {
		const cache = memoryCache();
		const d = destination();
		const store = await selfstore('cache-ahead', { cache });
		await store.connectTarget(d.target);
		await store.put('notes', { id: 'n1', text: 'A' });
		await store.flush();

		d.online(false);
		await store.put('notes', { id: 'n1', text: 'B' });
		await store.flush();
		await store.put('notes', { id: 'n1', text: 'A' });
		await store.flush();
		store.dispose();

		const restarted = await selfstore('cache-ahead', { cache });
		try {
			expect((await restarted.get('notes', 'n1'))?.text).toBe('A');
		} finally {
			restarted.dispose();
		}
	});
});
