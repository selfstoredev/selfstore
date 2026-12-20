/**
 * The digest journal notary against a fake journal serving the shapes a real
 * one publishes: the deposit answers with the journal's receipt, and the
 * receipt completes once a tour covering its line is anchored in Bitcoin.
 */

import { describe, expect, it, vi } from 'vitest';
import { fromBase64 } from '../selfstore/base64';
import { digestJournalNotary } from './journal';
import { completeProof, prove, type Proof, type Receipt } from './proof';

const HELLO_HASH = '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03';
const OTHER_HASH = 'a424ba415b2b5e06757faeff2276700e5fa1f1c581ebe2d37b50ca8039e92cfa';
const ID = '80d2d6df68c68605cc8f7ed90783c0f406b0c0e0fd57e9f51b73b3dd23f9bce5';
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

const RECEIPT = {
	version: 1,
	sha256: HELLO_HASH,
	jour: '2026-10-13',
	depose: '2026-10-13T09:12:44.120Z',
	source: 'declare',
	libelle: 'inventory',
	sel: '00112233445566778899aabbccddeeff'
};
const LINE = `{"sha256":"${HELLO_HASH}","jour":"2026-10-13","place":2,"recu":"${ID}"}`;

const deposits = (...lines: string[]): string => lines.map((l) => `${l}\n`).join('');
const OTHER_LINE = `{"sha256":"${OTHER_HASH}","jour":"2026-10-13","place":1,"recu":"${'0'.repeat(64)}"}`;

interface TourShape {
	id: string;
	instant?: string;
	depots: number;
	ots: string;
	bloc: number | null;
	horodatage: string | null;
	fichiers: string[];
}

function tour(id: string, depots: number, ots = 'bitcoin', tsr = false): TourShape {
	const files = [`${id}.json`, `${id}.racine`, `${id}.racine.ots`];
	return {
		id,
		depots,
		ots,
		bloc: ots === 'bitcoin' ? 971230 : null,
		horodatage: tsr ? 'fait' : null,
		fichiers: tsr ? [...files, `${id}.racine.tsr`] : files
	};
}

interface Journal {
	deposit?: () => Response;
	deposits?: string;
	tours?: TourShape[];
}

/** A fetch that plays the journal, recording every call. */
function journal(
	serve: Journal
): typeof fetch & { calls: { url: string; init?: RequestInit }[]; serve: Journal } {
	const calls: { url: string; init?: RequestInit }[] = [];
	const routes: Record<string, () => Response> = {
		'/api/depots': serve.deposit ?? (() => Response.json({ id: ID, ligne: LINE, recu: RECEIPT })),
		'/empreintes/depots.jsonl': () => new Response(serve.deposits ?? ''),
		'/tours.json': () =>
			Response.json({ tours: (serve.tours ?? []).map((t) => ({ ...t, racine: `root-${t.id}` })) })
	};
	const fake = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init });
		const path = new URL(String(url)).pathname;
		const file = /^\/empreintes\/(.+\.racine\.(ots|tsr))$/.exec(path);
		if (file) return Promise.resolve(new Response(bytes(file[1]) as BodyInit));
		return Promise.resolve(routes[path]?.() ?? new Response('', { status: 404 }));
	};
	return Object.assign(fake as typeof fetch, { calls, serve });
}

const URL_BASE = 'https://journal.example';

async function deposited(fetch: typeof globalThis.fetch): Promise<Proof> {
	return prove(bytes('hello\n'), {
		notary: digestJournalNotary({ url: `${URL_BASE}/`, fetch }),
		label: 'inventory'
	});
}

describe('digestJournalNotary deposit', () => {
	it('posts only the digest and the label, and keeps the journal receipt', async () => {
		const fetch = journal({});
		const proof = await deposited(fetch);

		expect(fetch.calls).toHaveLength(1);
		expect(fetch.calls[0].url).toBe(`${URL_BASE}/api/depots`);
		expect(JSON.parse(fetch.calls[0].init?.body as string)).toEqual({
			sha256: HELLO_HASH,
			libelle: 'inventory'
		});
		expect(proof).toMatchObject({
			notary: 'digest-journal',
			hash: HELLO_HASH,
			label: 'inventory',
			depositedAt: RECEIPT.depose,
			complete: false,
			evidence: { journal: URL_BASE, id: ID, line: LINE, receipt: JSON.stringify(RECEIPT) }
		});
	});

	it('sends the journal deposit type with the digest and the label', async () => {
		const fetch = journal({});
		const notary = digestJournalNotary({ url: URL_BASE, fetch, type: 'affichage' });
		const receipt = await notary.deposit(HELLO_HASH, 'PC 069 123 24 A0001');
		expect(JSON.parse(fetch.calls[0].init?.body as string)).toEqual({
			sha256: HELLO_HASH,
			libelle: 'PC 069 123 24 A0001',
			type: 'affichage'
		});
		expect(receipt.label).toBe('PC 069 123 24 A0001');
	});

	it('sends no label field when there is none', async () => {
		const fetch = journal({});
		const notary = digestJournalNotary({ url: URL_BASE, fetch, name: 'my-journal' });
		const receipt = await notary.deposit(HELLO_HASH);
		expect(JSON.parse(fetch.calls[0].init?.body as string)).toEqual({ sha256: HELLO_HASH });
		expect(receipt.notary).toBe('my-journal');
		expect(receipt.label).toBeUndefined();
	});

	it('refuses an answer for another digest', async () => {
		const fetch = journal({
			deposit: () =>
				Response.json({ id: ID, ligne: LINE, recu: { ...RECEIPT, sha256: OTHER_HASH } })
		});
		await expect(deposited(fetch)).rejects.toMatchObject({ code: 'NOTARY_REFUSED' });
	});

	it('refuses an answer that is not a receipt', async () => {
		for (const body of ['<html>', '{}', JSON.stringify({ id: 'x', ligne: LINE, recu: RECEIPT })]) {
			const fetch = journal({ deposit: () => new Response(body) });
			await expect(deposited(fetch)).rejects.toMatchObject({ code: 'NOTARY_REFUSED' });
		}
	});

	it('tells a full journal (retry later) from a refusal', async () => {
		const full = journal({ deposit: () => new Response('', { status: 429 }) });
		await expect(deposited(full)).rejects.toMatchObject({ code: 'NOTARY_UNAVAILABLE' });
		const bad = journal({ deposit: () => new Response('', { status: 400 }) });
		await expect(deposited(bad)).rejects.toMatchObject({ code: 'NOTARY_REFUSED' });
		const down = Object.assign(() => Promise.reject(new Error('offline')), {}) as typeof fetch;
		await expect(deposited(down)).rejects.toMatchObject({ code: 'NOTARY_UNAVAILABLE' });
	});
});

/** A 200 whose body breaks off after the headers. */
const brokenOff = (): Response =>
	new Response(
		new ReadableStream({
			pull(controller) {
				controller.error(new TypeError('terminated'));
			}
		})
	);

describe('a body that breaks off', () => {
	it('is a journal to retry, not a refusal', async () => {
		const fetch = journal({ deposit: brokenOff });
		await expect(deposited(fetch)).rejects.toMatchObject({ code: 'NOTARY_UNAVAILABLE' });
	});
});

describe('digestJournalNotary complete', () => {
	async function completed(serve: Journal): Promise<Receipt> {
		const fetch = journal(serve);
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		return completeProof(await deposited(fetch), { notary });
	}

	it('stays incomplete while the line is not published', async () => {
		expect((await completed({ deposits: deposits(OTHER_LINE) })).complete).toBe(false);
	});

	it('stays incomplete while no tour covers the line, or its tour is not in Bitcoin yet', async () => {
		const published = deposits(OTHER_LINE, LINE);
		expect((await completed({ deposits: published, tours: [tour('t1', 1)] })).complete).toBe(false);
		const pending = await completed({
			deposits: published,
			tours: [tour('t1', 1), tour('t2', 2, 'calendrier')]
		});
		expect(pending.complete).toBe(false);
	});

	it('completes with the first covering tour, its anchor proof and its timestamp', async () => {
		const proof = await completed({
			deposits: deposits(OTHER_LINE, LINE),
			tours: [tour('t1', 1), tour('t2', 2, 'bitcoin', true), tour('t3', 3)]
		});
		expect(proof).toMatchObject({
			complete: true,
			hash: HELLO_HASH,
			size: 6,
			evidence: { id: ID, tour: 't2', root: 'root-t2', block: '971230' }
		});
		expect(new TextDecoder().decode(fromBase64(proof.evidence.ots))).toBe('t2.racine.ots');
		expect(new TextDecoder().decode(fromBase64(proof.evidence.tsr))).toBe('t2.racine.tsr');
	});

	it('completes with a later tour anchored while the first covering one is not', async () => {
		const proof = await completed({
			deposits: deposits(OTHER_LINE, LINE),
			tours: [tour('t1', 1), tour('t2', 2, 'calendrier'), tour('t3', 3)]
		});
		expect(proof).toMatchObject({ complete: true, evidence: { tour: 't3', root: 'root-t3' } });
		expect(new TextDecoder().decode(fromBase64(proof.evidence.ots))).toBe('t3.racine.ots');
	});

	it('leaves the timestamp out when the journal did not stamp that root', async () => {
		const proof = await completed({ deposits: deposits(LINE), tours: [tour('t1', 1)] });
		expect(proof.complete).toBe(true);
		expect(proof.evidence.tsr).toBeUndefined();
	});

	it('refuses a journal that lists the receipt for another digest, or an unreadable file', async () => {
		const swapped = LINE.replace(HELLO_HASH, OTHER_HASH);
		const tours = [tour('t1', 1)];
		await expect(completed({ deposits: deposits(swapped), tours })).rejects.toMatchObject({
			code: 'NOTARY_REFUSED'
		});
		await expect(completed({ deposits: 'not json\n', tours })).rejects.toMatchObject({
			code: 'NOTARY_REFUSED'
		});
	});

	const DEPOSITS_FILE = `${URL_BASE}/empreintes/depots.jsonl`;
	const reads = (fetch: ReturnType<typeof journal>): number =>
		fetch.calls.filter((c) => c.url === DEPOSITS_FILE).length;

	it('does not read the deposits file while no tour could cover the line', async () => {
		const folded = { instant: '2026-10-13T06:00:00Z' };
		for (const tours of [
			[],
			[{ ...tour('t1', 9), ...folded }],
			[tour('t1', 9, 'calendrier')],
			[{ ...tour('t1', 9), ...folded }, tour('t2', 9, 'calendrier')]
		]) {
			const fetch = journal({ deposits: deposits(LINE), tours });
			const notary = digestJournalNotary({ url: URL_BASE, fetch });
			const receipt = await completeProof(await deposited(fetch), { notary });
			expect(receipt.complete).toBe(false);
			expect(reads(fetch)).toBe(0);
		}
	});

	it('reads the deposits file once a tour folded after the deposit is anchored', async () => {
		const fetch = journal({
			deposits: deposits(LINE),
			tours: [
				{ ...tour('t1', 0), instant: '2026-10-13T06:00:00Z' },
				{ ...tour('t2', 1), instant: '2026-10-13T09:12:44.500Z' }
			]
		});
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const receipt = await completeProof(await deposited(fetch), { notary });
		expect(receipt).toMatchObject({ complete: true, evidence: { tour: 't2' } });
		expect(reads(fetch)).toBe(1);
	});

	it('reads the deposits file once per state of the tour list, not once per receipt', async () => {
		const fetch = journal({ deposits: deposits(OTHER_LINE, LINE), tours: [tour('t1', 2)] });
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const first = await deposited(fetch);
		const second = await deposited(fetch);
		expect((await completeProof(first, { notary })).complete).toBe(true);
		expect((await completeProof(second, { notary })).complete).toBe(true);
		expect(reads(fetch)).toBe(1);

		fetch.serve.tours = [tour('t1', 2), tour('t2', 3)];
		await completeProof(second, { notary });
		expect(reads(fetch)).toBe(2);
	});

	it('reads a copy that misses covered lines again a minute later, once per round', async () => {
		vi.useFakeTimers({ now: Date.parse('2026-12-18T09:00:00Z') });
		try {
			const fetch = journal({ deposits: deposits(OTHER_LINE), tours: [tour('t1', 2)] });
			const notary = digestJournalNotary({ url: URL_BASE, fetch });
			const first = await deposited(fetch);
			const second = await deposited(fetch);
			expect((await completeProof(first, { notary })).complete).toBe(false);
			expect((await completeProof(second, { notary })).complete).toBe(false);
			expect(reads(fetch)).toBe(1);

			fetch.serve.deposits = deposits(OTHER_LINE, LINE);
			vi.advanceTimersByTime(61_000);
			expect((await completeProof(first, { notary })).complete).toBe(true);
			expect(reads(fetch)).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('never lets a short copy that answers late replace a complete one', async () => {
		const base = journal({ deposits: deposits(OTHER_LINE, LINE), tours: [tour('t1', 2)] });
		let calls = 0;
		const fetch = ((url: string | URL | Request, init?: RequestInit) => {
			if (!String(url).endsWith('/empreintes/depots.jsonl') || ++calls > 1) return base(url, init);
			return new Promise<Response>((resolve) => {
				setTimeout(() => resolve(new Response(deposits(OTHER_LINE))), 20);
			});
		}) as typeof globalThis.fetch;
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const receipt = await deposited(base);
		const [late, onTime] = await Promise.all([
			completeProof(receipt, { notary }),
			completeProof(receipt, { notary })
		]);
		expect(onTime.complete).toBe(true);
		expect(late.complete).toBe(true);
		expect((await completeProof(receipt, { notary })).complete).toBe(true);
		expect(calls).toBe(2);
	});

	/** A receipt left pending by `served`, then completed a minute later by the full file. */
	async function pendingThenCompleted(served: string): Promise<void> {
		vi.useFakeTimers({ now: Date.parse('2026-12-18T12:00:00Z') });
		try {
			const fetch = journal({ deposits: served, tours: [tour('t1', 2)] });
			const notary = digestJournalNotary({ url: URL_BASE, fetch });
			const receipt = await deposited(fetch);
			expect((await completeProof(receipt, { notary })).complete).toBe(false);
			fetch.serve.deposits = deposits(OTHER_LINE, LINE);
			vi.advanceTimersByTime(61_000);
			expect((await completeProof(receipt, { notary })).complete).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	}

	it('counts a deposit cut short by the transfer as missing, and reads the file again', async () => {
		await pendingThenCompleted(`${OTHER_LINE}\n${LINE.slice(0, 20)}`);
	});

	it('never lets a late copy read for an older tour replace a longer one', async () => {
		const base = journal({ deposits: deposits(OTHER_LINE, LINE), tours: [tour('t1', 1)] });
		let calls = 0;
		const fetch = ((url: string | URL | Request, init?: RequestInit) => {
			if (!String(url).endsWith('/empreintes/depots.jsonl') || ++calls > 1) return base(url, init);
			return new Promise<Response>((resolve) => {
				setTimeout(() => resolve(new Response(deposits(OTHER_LINE))), 20);
			});
		}) as typeof globalThis.fetch;
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const receipt = await deposited(base);
		const old = completeProof(receipt, { notary });
		base.serve.tours = [tour('t1', 1), tour('t2', 2)];
		const fresh = completeProof(receipt, { notary });
		await Promise.all([old, fresh]);
		expect((await completeProof(receipt, { notary })).complete).toBe(true);
		expect(calls).toBe(2);
	});

	// Codex review of PR 307 (2026-12-18), findings 1 to 3.
	it('does not count an empty line as a deposit', async () => {
		await pendingThenCompleted(`${OTHER_LINE}\n\n`);
	});

	it('lets a readable copy of the same length replace a garbled one', async () => {
		const fetch = journal({ deposits: `${OTHER_LINE}\nnot json\n`, tours: [tour('t1', 2)] });
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const receipt = await deposited(fetch);
		await expect(completeProof(receipt, { notary })).rejects.toMatchObject({
			code: 'NOTARY_REFUSED'
		});
		fetch.serve.deposits = deposits(OTHER_LINE, LINE);
		expect((await completeProof(receipt, { notary })).complete).toBe(true);
	});

	// Codex audit of 2026-12-20, findings 1 to 3.
	it('refuses a deposits file whose line is JSON but not a deposit', async () => {
		const fetch = journal({ deposits: `{}\n${LINE}\n`, tours: [tour('t1', 2)] });
		const notary = digestJournalNotary({ url: URL_BASE, fetch });
		const receipt = await deposited(fetch);
		await expect(completeProof(receipt, { notary })).rejects.toMatchObject({
			code: 'NOTARY_REFUSED'
		});
	});

	it('keeps a sound copy when a longer garbled one arrives, and recovers', async () => {
		vi.useFakeTimers({ now: Date.parse('2026-12-20T09:00:00Z') });
		try {
			const fetch = journal({ deposits: deposits(OTHER_LINE), tours: [tour('t1', 2)] });
			const notary = digestJournalNotary({ url: URL_BASE, fetch });
			const receipt = await deposited(fetch);
			expect((await completeProof(receipt, { notary })).complete).toBe(false);
			fetch.serve.deposits = `${OTHER_LINE}\nnot json\nnot json either\n`;
			vi.advanceTimersByTime(61_000);
			expect((await completeProof(receipt, { notary })).complete).toBe(false);
			fetch.serve.deposits = deposits(OTHER_LINE, LINE);
			vi.advanceTimersByTime(61_000);
			expect((await completeProof(receipt, { notary })).complete).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('says the journal is unavailable when its tour list is not one', async () => {
		const fetch = journal({ deposits: deposits(OTHER_LINE, LINE), tours: [tour('t1', 2)] });
		const html = ((url: string | URL | Request, init?: RequestInit) =>
			String(url).endsWith('/tours.json')
				? Promise.resolve(new Response('<html>maintenance</html>', { status: 200 }))
				: fetch(url, init)) as typeof globalThis.fetch;
		const notary = digestJournalNotary({ url: URL_BASE, fetch: html });
		const receipt = await deposited(fetch);
		await expect(completeProof(receipt, { notary })).rejects.toMatchObject({
			code: 'NOTARY_UNAVAILABLE'
		});
	});

	it('says the journal is unavailable instead of reusing a short copy after a failed read', async () => {
		vi.useFakeTimers({ now: Date.parse('2026-12-18T14:00:00Z') });
		try {
			const base = journal({ deposits: deposits(OTHER_LINE), tours: [tour('t1', 2)] });
			let down = false;
			const fetch = ((url: string | URL | Request, init?: RequestInit) =>
				down && String(url).endsWith('/empreintes/depots.jsonl')
					? Promise.resolve(new Response('', { status: 503 }))
					: base(url, init)) as typeof globalThis.fetch;
			const notary = digestJournalNotary({ url: URL_BASE, fetch });
			const receipt = await deposited(base);
			expect((await completeProof(receipt, { notary })).complete).toBe(false);
			vi.advanceTimersByTime(61_000);
			down = true;
			await expect(completeProof(receipt, { notary })).rejects.toMatchObject({
				code: 'NOTARY_UNAVAILABLE'
			});
			await expect(completeProof(receipt, { notary })).rejects.toMatchObject({
				code: 'NOTARY_UNAVAILABLE'
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('refuses a receipt with no journal id', async () => {
		const notary = digestJournalNotary({ url: URL_BASE, fetch: journal({}) });
		const receipt: Receipt = {
			notary: 'digest-journal',
			hash: HELLO_HASH,
			depositedAt: RECEIPT.depose,
			complete: false,
			evidence: {}
		};
		await expect(notary.complete(receipt)).rejects.toMatchObject({ code: 'NOTARY_REFUSED' });
	});
});
