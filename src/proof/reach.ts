// One way to call a notary over HTTP, so every adapter maps the same failures
// to the same codes: unreachable, overloaded or rate-limited is worth a retry,
// any other refusal is not.

import { SelfstoreError } from '../selfstore/errors';

/** How long a notary has to answer, body included, when the caller gives no signal. */
export const NOTARY_TIMEOUT_MS = 30_000;

/**
 * Fetch `url`, throwing NOTARY_UNAVAILABLE or NOTARY_REFUSED instead of returning a failure.
 * Without a signal of the caller's, the call is bounded: proofs complete one after the
 * other, and a notary that never answers held every one queued behind it.
 */
export async function reach(
	send: typeof fetch,
	url: string,
	init: RequestInit | undefined,
	who: string,
	timeoutMs = NOTARY_TIMEOUT_MS
): Promise<Response> {
	let response: Response;
	try {
		response = await send(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
	} catch (e) {
		throw new SelfstoreError(
			'NOTARY_UNAVAILABLE',
			`${who} could not be reached: ${(e as Error).message}`
		);
	}
	if (!response.ok) {
		const code =
			response.status >= 500 || response.status === 429 ? 'NOTARY_UNAVAILABLE' : 'NOTARY_REFUSED';
		throw new SelfstoreError(code, `${who} answered ${response.status}`);
	}
	return response;
}

/** Read the body of an answer: a connection that drops after the headers is
 *  NOTARY_UNAVAILABLE, worth a retry, never a refusal or a bare error. */
async function readBody<T>(read: () => Promise<T>, who: string): Promise<T> {
	try {
		return await read();
	} catch (e) {
		throw new SelfstoreError(
			'NOTARY_UNAVAILABLE',
			`${who} broke off its answer: ${(e as Error).message}`
		);
	}
}

/** The body of an answer as text. */
export const textOf = (response: Response, who: string): Promise<string> =>
	readBody(() => response.text(), who);

/** The body of an answer as bytes. */
export const bytesOf = async (response: Response, who: string): Promise<Uint8Array> =>
	new Uint8Array(await readBody(() => response.arrayBuffer(), who));
