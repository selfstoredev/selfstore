import { describe, it, expect, vi, beforeEach } from 'vitest';
import { findOrCreateOwnFile, type DriveOptions, type DriveAuth } from './drive';
import type { KV } from '../cache';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function createMockAuth(behavior: {
	tokenThrows: boolean;
	reconnectResult: boolean;
	secondToken: string;
}): DriveAuth {
	let tokenCalls = 0;
	return {
		async token() {
			tokenCalls++;
			if (tokenCalls === 1 && behavior.tokenThrows) throw new Error('expired');
			return behavior.secondToken;
		},
		async reconnect() {
			return behavior.reconnectResult;
		},
		async forget() {}
	};
}

function createMockKV(): KV {
	const m = new Map<string, unknown>();
	return {
		async get<T>(k: string) {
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

describe('findOrCreateOwnFile catch block (lines 324-325)', () => {
	beforeEach(() => {
		mockFetch.mockReset();
		mockFetch.mockResolvedValue({ ok: true, json: async () => ({ files: [{ id: 'existing' }] }) });
	});

	it('returns null when token throws and reconnect returns false', async () => {
		const auth = createMockAuth({ tokenThrows: true, reconnectResult: false, secondToken: 't2' });
		const kv = createMockKV();
		const opts: DriveOptions = { auth, kv, fileName: 'backup.json' };

		const result = await findOrCreateOwnFile(opts);

		expect(result).toBeNull();
	});

	it('returns existing file when token throws, reconnect true, file exists', async () => {
		const auth = createMockAuth({ tokenThrows: true, reconnectResult: true, secondToken: 't2' });
		const kv = createMockKV();
		const opts: DriveOptions = { auth, kv, fileName: 'backup.json' };

		const result = await findOrCreateOwnFile(opts);

		expect(result).toEqual({ fileId: 'existing', created: false });
	});

	it('returns created file when token throws, reconnect true, no existing file', async () => {
		mockFetch
			.mockResolvedValueOnce({ ok: true, json: async () => ({ files: [] }) })
			.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'created' }) });

		const auth = createMockAuth({ tokenThrows: true, reconnectResult: true, secondToken: 't2' });
		const kv = createMockKV();
		const opts: DriveOptions = { auth, kv, fileName: 'backup.json' };

		const result = await findOrCreateOwnFile(opts);

		expect(result).toEqual({ fileId: 'created', created: true });
	});
});
