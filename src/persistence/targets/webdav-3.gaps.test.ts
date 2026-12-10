import { describe, it, expect, vi, afterEach } from 'vitest';
import { connect } from './webdav';
import { SelfstoreError, AuthExpiredError } from '../../selfstore';
import type { KV } from '../cache';
import type { WebdavConfig } from './webdav';

function memKV(): KV {
	const m = new Map<string, unknown>();
	return {
		async get<T>(k: string) {
			return m.get(k) as T | undefined;
		},
		async set(k, v) {
			m.set(k, v);
		},
		async del(k) {
			m.delete(k);
		}
	};
}

const CFG: WebdavConfig = {
	url: 'https://cloud.example/backup.zip',
	username: 'me',
	password: 'secret'
};

function stubFetch(status: number) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response(null, { status }))
	);
}

afterEach(() => vi.unstubAllGlobals());

describe('webdav target errors', () => {
	it('throws AuthExpiredError on 403 save', async () => {
		stubFetch(200);
		const target = await connect({ kv: memKV(), config: CFG });
		if (!target) throw new Error('Failed to connect');

		stubFetch(403);
		await expect(target.save(new Blob(['data']))).rejects.toThrow(
			new AuthExpiredError('WebDAV rejected the credentials (403).')
		);
	});

	it('throws SelfstoreError on 500 save', async () => {
		stubFetch(200);
		const target = await connect({ kv: memKV(), config: CFG });
		if (!target) throw new Error('Failed to connect');

		stubFetch(500);
		await expect(target.save(new Blob(['data']))).rejects.toThrow(
			new SelfstoreError('TARGET_WRITE_FAILED', 'WebDAV PUT failed: 500')
		);
	});
});
