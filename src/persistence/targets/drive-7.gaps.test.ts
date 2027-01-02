import { describe, it, expect, vi, beforeEach } from 'vitest';
import { findOrCreateOwnFile, type DriveOptions, type DriveAuth } from './drive';
import type { KV } from '../cache';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function createMockAuth(behavior: {
	tokenThrows: boolean;
	reconnectResult: boolean;
	secondToken: string;
}): DriveAuth & { reconnect: ReturnType<typeof vi.fn> } {
	let reconnected = false;
	return {
		async token() {
			// The fresh token exists only once the session was reconnected, so a
			// path that skips reconnect() cannot reach it.
			if (behavior.tokenThrows && !reconnected) throw new Error('expired');
			return behavior.secondToken;
		},
		reconnect: vi.fn(async () => {
			reconnected = behavior.reconnectResult;
			return behavior.reconnectResult;
		}),
		async forget() {}
	};
}

/** Every request made so far carried the reconnected session's token. */
function expectEveryCallAuthorized(token: string): void {
	expect(mockFetch).toHaveBeenCalled();
	for (const [, init] of mockFetch.mock.calls as [string, RequestInit][]) {
		expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
	}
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
		expect(auth.reconnect).toHaveBeenCalledOnce();
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it('returns existing file when token throws, reconnect true, file exists', async () => {
		const auth = createMockAuth({ tokenThrows: true, reconnectResult: true, secondToken: 't2' });
		const kv = createMockKV();
		const opts: DriveOptions = { auth, kv, fileName: 'backup.json' };

		const result = await findOrCreateOwnFile(opts);

		expect(result).toEqual({ fileId: 'existing', created: false });
		expect(auth.reconnect).toHaveBeenCalledOnce();
		expectEveryCallAuthorized('t2');
	});

	// Audit Codex of 2027-01-01: two namesakes left by racing creates, and the
	// search took whichever Drive listed first.
	it('asks Drive for the most recently written namesake', async () => {
		const auth = createMockAuth({ tokenThrows: false, reconnectResult: true, secondToken: 't2' });
		await findOrCreateOwnFile({ auth, kv: createMockKV(), fileName: 'backup.json' });
		const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toContain('orderBy=modifiedTime%20desc');
		expect(url).toContain('pageSize=1');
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
		expect(auth.reconnect).toHaveBeenCalledOnce();
		expectEveryCallAuthorized('t2');
		const [url, init] = mockFetch.mock.calls[1] as [string, RequestInit];
		expect(url).toContain('uploadType=multipart');
		expect(init.method).toBe('POST');
		expect(String(init.body)).toContain('"name":"backup.json"');
	});
});
