import { describe, expect, it } from 'vitest';
import { reach } from './reach';

describe('reach', () => {
	it('gives up on a notary that never answers, as NOTARY_UNAVAILABLE', async () => {
		const silent = ((_url: string, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
			})) as typeof fetch;
		await expect(
			reach(silent, 'https://n.example', undefined, 'the notary', 20)
		).rejects.toMatchObject({
			code: 'NOTARY_UNAVAILABLE'
		});
	});

	it('keeps the signal the caller gives', async () => {
		const own = new AbortController();
		let seen: AbortSignal | null | undefined;
		const send = ((_url: string, init?: RequestInit) => {
			seen = init?.signal;
			return Promise.resolve(new Response('ok'));
		}) as typeof fetch;
		await reach(send, 'https://n.example', { signal: own.signal }, 'the notary');
		expect(seen).toBe(own.signal);
	});
});
