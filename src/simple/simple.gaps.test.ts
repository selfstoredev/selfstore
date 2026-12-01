import { afterEach, describe, expect, it, vi } from 'vitest';
import { selfstore } from './simple';
import { memoryCache } from '../persistence/cache';
import { SelfstoreError } from '../selfstore/errors';

describe('connectWebdav', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('throws SelfstoreError when target is unavailable', async () => {
		// The network is refused here, not dialled: a CI runner's DNS or proxy must not decide the test.
		vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));
		const cache = memoryCache();
		const store = await selfstore<{ t: { id: string } }>('test-webdav', { cache });

		const config = {
			url: 'https://invalid.example.com',
			username: 'user',
			password: 'pass'
		};

		try {
			const err = await store.connectWebdav(config).then(
				() => expect.unreachable('connectWebdav should have thrown'),
				(e: unknown) => e
			);
			expect(err).toBeInstanceOf(SelfstoreError);
			const selfstoreErr = err as SelfstoreError;
			expect(selfstoreErr.code).toBe('TARGET_UNAVAILABLE');
			expect(selfstoreErr.message).toBe(
				'The WebDAV server did not answer (URL, credentials or CORS).'
			);
		} finally {
			store.dispose();
		}
	});
});
