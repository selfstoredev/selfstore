import { expect, it, vi, afterEach } from 'vitest';
import { connect, peer, type WebdavConfig, type WebdavPeerOptions } from './webdav';
import type { KV } from '../cache';

// minimal in‑memory KV implementation required by the module
function memKV(): KV {
	const store = new Map<string, unknown>();
	return {
		async get<T = unknown>(k: string) {
			return store.get(k) as T | undefined;
		},
		async set(k: string, v: unknown) {
			store.set(k, v);
		},
		async del(k: string) {
			store.delete(k);
		}
	};
}

// no real network – any fetch call that reaches the stub will throw a generic error
afterEach(() => vi.unstubAllGlobals());

it('connect throws TypeError with exact message for an unparsable URL (line 90)', async () => {
	const cfg: WebdavConfig = {
		url: 'not a valid url',
		username: 'u',
		password: 'p'
	};
	const kv = memKV();
	await expect(connect({ kv, config: cfg })).rejects.toThrow(
		`webdavTarget: invalid URL "${cfg.url}".`
	);
});

it('peer throws the same TypeError when Basic‑auth is supplied for an unparsable URL (line 90 via assertSecureUrl)', async () => {
	const opts: WebdavPeerOptions = {
		url: '://missing-scheme',
		username: 'u',
		password: 'p'
	};
	// stub fetch to ensure the function does not proceed past URL validation
	vi.stubGlobal('fetch', vi.fn());

	await expect(() => peer(opts)).toThrow(`webdavTarget: invalid URL "${opts.url}".`);
});
