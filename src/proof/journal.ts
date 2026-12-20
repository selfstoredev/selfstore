// A notary over a public digest journal: a service that takes a SHA-256 with
// no account, writes it as one line of a public deposits file, and folds that
// file into a Merkle tree it anchors in Bitcoin (OpenTimestamps) and often
// stamps under RFC 3161 too. The deposit answers at once with the journal's
// own receipt; the anchor comes hours later, so `complete` is what fetches it.
//
// The protocol, relative to the journal's base URL:
//   POST /api/depots              {"sha256", "libelle"?, "type"?} -> 201
//        {"id", "jour", "place", "ligne", "recu": {"sha256", "depose", ...}}
//   GET  /empreintes/depots.jsonl one JSON line per deposit, in order, with "recu" = id
//   GET  /tours.json              {"tours": [{"id", "instant"?, "racine", "depots", "ots",
//                                  "bloc", "horodatage", "fichiers"}]}; a tour covers the
//                                  first `depots` lines of the deposits file as it
//                                  stood at its `instant`
//   GET  /empreintes/<tour>.racine.ots, /empreintes/<tour>.racine.tsr

import { toBase64 } from '../selfstore/base64';
import { SelfstoreError } from '../selfstore/errors';
import type { Notary, Receipt } from './proof';
import { bytesOf as bodyBytes, reach, textOf } from './reach';

export interface JournalOptions {
	/** The journal's base URL, e.g. 'https://journal.example'. */
	url: string;
	/** Receipt `notary` field. Defaults to 'digest-journal'. */
	name?: string;
	/**
	 * The journal's deposit type, sent as `type` with every deposit (a journal
	 * that issues typed receipts, such as a permit display, keys them on it).
	 * None by default: the deposit is the journal's ordinary one.
	 */
	type?: string;
	/** Injected for tests and relays; defaults to the global fetch. */
	fetch?: typeof fetch;
}

interface Deposit {
	id: string;
	ligne: string;
	recu: { sha256: string; depose: string };
}

interface Tour {
	id: string;
	instant?: string;
	racine: string;
	depots: number;
	ots: string;
	bloc: number | null;
	horodatage: string | null;
	fichiers?: string[];
}

const HEX_ID = /^[0-9a-f]{64}$/;

function refused(message: string): SelfstoreError {
	return new SelfstoreError('NOTARY_REFUSED', message);
}

function readDeposit(body: unknown): Deposit {
	const d = body as Partial<Deposit> | null;
	if (
		typeof d?.id !== 'string' ||
		!HEX_ID.test(d.id) ||
		typeof d.ligne !== 'string' ||
		typeof d.recu?.sha256 !== 'string' ||
		typeof d.recu.depose !== 'string'
	) {
		throw refused('the journal answered without a receipt');
	}
	return d as Deposit;
}

function parseLine(text: string): { recu?: string; sha256?: string } {
	try {
		return JSON.parse(text) as { recu?: string; sha256?: string };
	} catch {
		throw refused('the journal published an unreadable deposits file');
	}
}

/**
 * Whether a tour can cover a line deposited at `depositedAt`: a tour folded the
 * file before the deposit cannot, whatever its size. A journal that publishes
 * no `instant` leaves the question open.
 */
function mayCover(tour: Tour, depositedAt: string): boolean {
	if (tour.instant === undefined) return true;
	const folded = Date.parse(tour.instant);
	const deposited = Date.parse(depositedAt);
	return Number.isNaN(folded) || Number.isNaN(deposited) || folded > deposited;
}

/**
 * Whether reading the deposits file can complete the receipt: only once a tour
 * folded after the deposit is anchored in Bitcoin. Until then no tour
 * covering the line is anchored, and the receipt stays
 * as it is without the file (which grows with every deposit of every user).
 */
function worthReading(tours: readonly Tour[], depositedAt: string): boolean {
	return tours.some((t) => t.depots > 0 && t.ots === 'bitcoin' && mayCover(t, depositedAt));
}

/** How long a copy of the deposits file shorter than the last tour is trusted. */
const STALE_COPY_MS = 60_000;

/**
 * Complete deposit lines in a copy of the deposits file: those its newline
 * closes. A last line cut short by the transfer is not one, so a copy that
 * stops in the middle of a deposit counts as missing it.
 */
function closedLines(deposits: string): string[] {
	return deposits.split('\n').slice(0, -1).filter(Boolean);
}

function lineCount(deposits: string): number {
	// The lines rankOf reads, no more: an empty line closed by two newlines is
	// not a deposit, and counting it made a short copy pass for a complete one.
	return closedLines(deposits).length;
}

/** A deposit line names its receipt and its digest: `{}` or `null` is not one, and would shift every rank after it. */
const isDepositLine = (line: unknown): boolean => {
	const d = line as { recu?: unknown; sha256?: unknown } | null;
	return typeof d?.recu === 'string' && typeof d.sha256 === 'string';
};

/** Every closed line is a deposit: a copy with a garbled or foreign line is not a copy to keep. */
const readable = (deposits: string): boolean =>
	closedLines(deposits).every((l) => isDepositLine(jsonOrNull(l)));

/** The tour list, or NOTARY_UNAVAILABLE for an answer that is not one (an HTML page served with a 200). */
function readTours(text: string): Tour[] {
	const tours = (jsonOrNull(text) as { tours?: unknown } | null)?.tours;
	const valid =
		Array.isArray(tours) &&
		tours.every((t) => {
			const tour = t as Partial<Tour> | null;
			return (
				typeof tour?.id === 'string' &&
				typeof tour.depots === 'number' &&
				typeof tour.ots === 'string'
			);
		});
	if (!valid)
		throw new SelfstoreError('NOTARY_UNAVAILABLE', 'the journal served an unreadable tour list');
	return tours as Tour[];
}

/** 1-based rank of the deposit line whose receipt id is `id`, or 0. */
function rankOf(deposits: string, id: string, hash: string): number {
	// Only the lines a newline closes: a last line cut short by the transfer is
	// a deposit still to come, not an unreadable file.
	for (const [index, text] of closedLines(deposits).entries()) {
		const line = parseLine(text);
		if (!isDepositLine(line)) throw refused('the journal published an unreadable deposits file');
		if (line.recu !== id) continue;
		if (line.sha256 !== hash) throw refused('the journal lists this receipt for another digest');
		return index + 1;
	}
	return 0;
}

/**
 * A notary over a public digest journal (the protocol is at the top of this
 * file). The label is sent as the journal's `libelle`: keep it a TYPE, unless
 * the journal's `type` (an option of the notary) says what the label is.
 *
 * On deposit the receipt is incomplete; its evidence holds the journal's
 * address, the receipt `id`, the public `line` and the journal's own `receipt`
 * as JSON - the file its verifier reads. `complete` finds the first tour that
 * covers the line and is anchored in Bitcoin, and completes the
 * receipt with `tour`, `root`, `block`, the `.ots` proof and, when the journal
 * stamped that root, the `.tsr` token (both base64). Checking the Merkle path
 * from the line to the root is the journal's verifier's job.
 *
 * `complete` reads the tour list first and the deposits file only when a tour
 * folded after the deposit is anchored: the file lists every deposit of every
 * user and grows without end, the tour list stays small.
 */
/** Parsed JSON, or null for an answer that is not JSON (a refusal, read by `readDeposit`). */
function jsonOrNull(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

export function digestJournalNotary(options: JournalOptions): Notary {
	const name = options.name ?? 'digest-journal';
	const base = options.url.replace(/\/+$/, '');
	const typed = options.type === undefined ? {} : { type: options.type };
	const send = options.fetch ?? globalThis.fetch;
	const get = (path: string): Promise<Response> =>
		reach(send, `${base}${path}`, undefined, 'the journal');
	const WHO = 'the journal';
	const bytesOf = async (path: string): Promise<string> =>
		toBase64(await bodyBytes(await get(path), WHO));
	// The deposits file, read once per state of the tour list: a line covered by
	// a known tour was already in the copy read after that tour was listed, so a
	// round that completes many receipts reads the file once, not once each.
	// The best copy of the deposits file read so far. The file only grows, so a
	// copy with more complete lines is a newer one: a copy never gives way to a
	// shorter one, whatever tour it was read for or the order the answers came
	// back in. A copy that holds every line the last tour covers is used as it
	// is; a shorter one (a CDN can serve the new tour list before the file it
	// folded) is read again at most once per STALE_COPY_MS, or as soon as a
	// newer tour covers more lines, so a round of `completePending()` still
	// downloads the file once.
	// A garbled copy is never relied on: it is read again on the next call, and
	// a readable copy of the same length replaces it. The minute starts only
	// once a read succeeded, so a notary that stops answering says so instead of
	// hiding behind the short copy it served last.
	let best: { text: string; lines: number; readable: boolean } | undefined;
	let lastRead = Number.NEGATIVE_INFINITY;
	let lastNeeded = 0;
	const depositsFile = async (tours: readonly Tour[]): Promise<string> => {
		const needed = tours.at(-1)?.depots ?? 0;
		const recent = needed <= lastNeeded && Date.now() - lastRead < STALE_COPY_MS;
		if (best?.readable && (best.lines >= needed || recent)) return best.text;
		const text = await textOf(await get('/empreintes/depots.jsonl'), WHO);
		lastRead = Date.now();
		lastNeeded = needed;
		const copy = { text, lines: lineCount(text), readable: readable(text) };
		// Only a readable copy takes the place of a readable one: a garbled answer
		// longer than the sound copy used to evict it for good.
		if (
			!best ||
			(copy.readable
				? !best.readable || copy.lines > best.lines
				: !best.readable && copy.lines > best.lines)
		)
			best = copy;
		return best.text;
	};

	return {
		name,
		async deposit(hash: string, label?: string): Promise<Receipt> {
			const response = await reach(
				send,
				`${base}/api/depots`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						sha256: hash,
						...(label === undefined ? {} : { libelle: label }),
						...typed
					})
				},
				'the journal'
			);
			const deposit = readDeposit(jsonOrNull(await textOf(response, WHO)));
			return {
				notary: name,
				hash: deposit.recu.sha256,
				...(label === undefined ? {} : { label }),
				depositedAt: deposit.recu.depose,
				complete: false,
				evidence: {
					journal: base,
					id: deposit.id,
					line: deposit.ligne,
					receipt: JSON.stringify(deposit.recu)
				}
			};
		},
		async complete(receipt: Receipt): Promise<Receipt> {
			const id = receipt.evidence.id;
			if (id === undefined) throw refused('the receipt carries no journal id');
			const tours = readTours(await textOf(await get('/tours.json'), WHO));
			if (!worthReading(tours, receipt.depositedAt)) return receipt;
			const rank = rankOf(await depositsFile(tours), id, receipt.hash);
			if (rank === 0) return receipt;
			// A tour covers the first `depots` lines, so every later one covers this
			// line too: the first ANCHORED among them completes it, and a first tour
			// whose anchor never comes no longer holds the receipt pending for good.
			const tour = tours.find((t) => t.depots >= rank && t.ots === 'bitcoin');
			if (tour === undefined) return receipt;
			const stamped = tour.horodatage !== null && tour.fichiers?.includes(`${tour.id}.racine.tsr`);
			return {
				...receipt,
				complete: true,
				evidence: {
					...receipt.evidence,
					tour: tour.id,
					root: tour.racine,
					...(tour.bloc === null ? {} : { block: String(tour.bloc) }),
					ots: await bytesOf(`/empreintes/${tour.id}.racine.ots`),
					...(stamped ? { tsr: await bytesOf(`/empreintes/${tour.id}.racine.tsr`) } : {})
				}
			};
		}
	};
}
