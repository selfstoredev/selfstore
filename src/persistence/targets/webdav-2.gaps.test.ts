import { describe, it, expect, vi, afterEach } from 'vitest';
import { connect } from './webdav';
import { SelfstoreError } from '../../selfstore';
import type { KV } from '../cache';
import type { WebdavConfig } from './webdav';
import type { BackupTarget } from '../target';

function memKV(): KV {
	const m = new Map<string, unknown>();
	return {
		async get<T = unknown>(k: string) {
			return m.get(k) as T | undefined;
		},
		async set(k: string, v: unknown) {
			m.set(k, v);
		},
		async del(k: string) {
			m.delete(k);
		}
	};
}

const CFG: WebdavConfig = {
	url: 'https://cloud.example/backup.zip',
	username: 'me',
	password: 'secret'
};

function stubFetch(responses: Record<string, Response>): void {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init?: RequestInit) => {
			const method = (init?.method ?? 'GET').toUpperCase();
			const res = responses[method];
			if (!res) throw new TypeError('network error');
			return res;
		})
	);
}

afterEach(() => vi.unstubAllGlobals());

describe('webdav load target-unavailable', () => {
	it('throws TARGET_UNAVAILABLE with exact message when GET returns 503', async () => {
		stubFetch({
			HEAD: new Response(null, { status: 200, headers: { ETag: '"v1"' } }),
			GET: new Response(null, { status: 503 })
		});

		const target: BackupTarget | null = await connect({ kv: memKV(), config: CFG });
		expect(target).toBeTypeOf('object');
		expect(target).not.toBeNull();

		let caught: unknown;
		try {
			await target!.load();
		} catch (e) {
			caught = e;
		}

		expect(caught).toBeInstanceOf(SelfstoreError);
		expect((caught as SelfstoreError).code).toBe('TARGET_UNAVAILABLE');
		expect((caught as SelfstoreError).message).toBe('WebDAV GET failed: 503');
	});
});
