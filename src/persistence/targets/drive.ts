/**
 * Google Drive backup target. Does the Drive REST file operations (find-or-create,
 * upload, download) for a single backup file. It only ships bytes; the store
 * decides whether they are encrypted. How an access token is obtained (a browser
 * OAuth flow, a backend broker, ...) is injected via DriveAuth, so this target
 * stays free of any specific auth strategy or backend.
 *
 * Beyond the standard connect/fromSession lifecycle, this module exposes
 * shared-file primitives (preview, adopt, findOrCreateOwnFile) for apps whose
 * users point several devices - or several people - at one Drive-hosted backup
 * file: preview it read-only, then adopt it as this device's backup.
 */

import type { BackupTarget } from '../target';
import type { KV } from '../cache';
import { boundedSignal, lifeLine } from './abort';
import { AuthExpiredError, SelfstoreError, isAuthExpired } from '../../selfstore';

/** KV key holding the connected backup's Drive file id. Public because app-level
 *  flows that operate on the same file (e.g. sharing it) need to read it. */
export const FILE_ID_KEY = 'driveFileId';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_ABOUT = 'https://www.googleapis.com/drive/v3/about';
/** Just enough of a permission to find the link grants and delete them. */
const PERMISSION_FIELDS = encodeURIComponent('permissions(id,type)');

/** A hung request must not spin forever behind a dead connection - the very
 *  "long moment trying to connect" a stuck backup shows. A deadline turns the
 *  hang into an ordinary error (transient: the store retries), never a gate.
 *  Data transfers get more room than metadata pokes. AbortSignal.timeout is
 *  minted per fetch (a fired signal cannot be reused across driveFetch's retry). */
const DATA_DEADLINE_MS = 30_000;
const META_DEADLINE_MS = 15_000;

/** How the target gets access. Injected, so the auth strategy lives in the app.
 *  Error protocol: a genuine loss of access (the session is gone, re-consent
 *  needed) must throw AuthExpiredError - or any error with code 'AUTH_EXPIRED' -
 *  while a transient offline/cold-start failure throws a plain error, so the
 *  store retries it instead of raising the reconnect gate. */
export interface DriveAuth {
	/** A fresh access token, or throw if access must be re-established. Pass
	 *  `{ forceRefresh: true }` to bypass any cached token and mint a new one:
	 *  the target calls this after a 401 to tell a merely STALE token (a refresh
	 *  fixes it, no gate) from a genuinely lost session (the refresh 401s too).
	 *  An implementation that cannot force a refresh may ignore the flag; the
	 *  target then retries with the same token, no worse than before.
	 *  `signal` fires when the target's in-flight work is cut (the user is
	 *  detaching): an implementation that runs its own retry loop should abort
	 *  it then (pass the signal to its fetches, stop retrying); ignoring the
	 *  signal only means the loop runs to its own deadline first. */
	token(opts?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<string>;
	/** Re-establish access with a user gesture; resolves to whether it worked. */
	reconnect(): Promise<boolean>;
	/** Forget the connection, locally and server-side. */
	forget(): Promise<void>;
}

/** Run a Drive request; if Google answers 401 the access token may just be
 *  STALE (rejected before its nominal expiry - rotation, an early revoke), so
 *  force a fresh token and try once more. Only a SECOND 401 means the session
 *  is genuinely gone. This is what stops a stale-token blip - common when a
 *  flow makes many Drive calls, e.g. group-mode republishing every converge -
 *  from raising the blocking reconnect gate over a still-valid connection. */
async function driveFetch(
	auth: DriveAuth,
	run: (token: string) => Promise<Response>,
	signal?: AbortSignal
): Promise<Response> {
	const r = await run(await auth.token({ signal }));
	if (r.status !== 401) return r;
	return run(await auth.token({ forceRefresh: true, signal }));
}

export interface DriveOptions {
	auth: DriveAuth;
	kv: KV;
	/** Name of the backup file created in the user's Drive. */
	fileName: string;
}

async function findExistingFile(token: string, fileNames: string[]): Promise<string | null> {
	for (const name of fileNames) {
		// 'me' in owners: a shared backup carries the same name but lives on someone
		// else's Drive - only an OWNED file may be (re)connected as the personal
		// backup, or a fresh connect could silently re-adopt theirs.
		// Escape the name for Drive's query grammar (backslash then single-quote):
		// a name carrying a quote must not break out of the `name='...'` clause and
		// alter the filter (encodeURIComponent handles transport, not query syntax).
		const safe = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
		const q = encodeURIComponent(`name='${safe}' and trashed=false and 'me' in owners`);
		// The most recently written namesake, not an arbitrary one: two creates
		// racing leave two files, and a reconnect must resume the one that moved
		// (audit Codex of 2027-01-01).
		const r = await fetch(
			`${DRIVE_FILES}?q=${q}&fields=files(id)&orderBy=modifiedTime%20desc&pageSize=1`,
			{
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(META_DEADLINE_MS)
			}
		);
		// Only a search that ANSWERED may conclude a file is absent: read as
		// absent, a failed one made the caller create an empty namesake.
		if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
		if (!r.ok) throw new SelfstoreError('TARGET_UNAVAILABLE', `Drive search failed: ${r.status}`);
		const data: { files?: { id: string }[] } = await r.json();
		const id = data.files?.[0]?.id;
		if (id) return id;
	}
	return null;
}

/** Classify a non-OK Drive write we could not otherwise handle (the 401 case is
 *  the caller's). A 404 - the bound file is gone (deleted, trashed, id no longer
 *  valid) - or a 403 that is not a rate limit (permission withdrawn, storage
 *  full) is PERMANENT: retrying writes the same doomed request forever (the
 *  silent "momentarily unreachable" trap), so the store must raise its gate and
 *  let the user reconnect to a fresh file or free space. A 403 rate limit and
 *  everything else (5xx, network) stay transient. The body carries Drive's
 *  `reason` (e.g. userRateLimitExceeded vs storageQuotaExceeded); absent, a bare
 *  403 is treated as permanent (the safer default - a real rate limit names
 *  itself). */
function isPermanentDriveWrite(status: number, body: string): boolean {
	if (status === 404) return true;
	if (status === 403) return !/ratelimit|dailylimit/i.test(body);
	return false;
}

async function createFile(token: string, fileName: string): Promise<string> {
	const boundary = 'SLFS_BOUNDARY';
	const meta = JSON.stringify({ name: fileName, mimeType: 'application/octet-stream' });
	const body = [
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
		meta,
		`\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--${boundary}--`
	].join('');
	const r = await fetch(`${DRIVE_UPLOAD}?uploadType=multipart`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': `multipart/related; boundary=${boundary}`
		},
		body,
		signal: AbortSignal.timeout(META_DEADLINE_MS)
	});
	if (!r.ok) throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive create failed: ${r.status}`);
	const data: { id: string } = await r.json();
	return data.id;
}

function makeTarget(opts: DriveOptions, fixedId?: string): BackupTarget {
	const { auth, kv } = opts;
	// A target is BOUND to one file for its whole life: the id is the fixed one,
	// or the remembered id CAPTURED on first use - never re-read per operation.
	// The old lazy per-call read let a backup SWITCH re-point the remembered id
	// while the OUTGOING target was still attached: its final courtesy flush
	// then wrote the old store (data and sync bookkeeping) into the file being
	// opened, silently merging two "isolated" backups.
	let captured: string | undefined = fixedId;
	const fileIdOf = async (): Promise<string | undefined> =>
		(captured ??= await kv.get<string>(FILE_ID_KEY));
	// The instance's LIFE line: abortInFlight() (a user detach) cuts every
	// suspended request now instead of at its deadline. Requests mint their
	// signal per call, so work started AFTER a cut lives normally.
	const life = lifeLine();
	const bounded = (ms: number): AbortSignal => boundedSignal(ms, life.current());
	return {
		kind: 'drive',
		label: 'Google Drive',
		abortInFlight: life.cut,
		async save(blob: Blob): Promise<string | null> {
			const fileId = await fileIdOf();
			if (!fileId) throw new SelfstoreError('NOT_CONNECTED', 'Drive not connected.');
			// fields=version: the response reports the file's new version, so the
			// store records exactly OUR write (no marker race with other replicas).
			const r = await driveFetch(
				auth,
				(token) =>
					fetch(`${DRIVE_UPLOAD}/${fileId}?uploadType=media&fields=version`, {
						method: 'PATCH',
						headers: {
							Authorization: `Bearer ${token}`,
							'Content-Type': 'application/octet-stream'
						},
						body: blob,
						signal: bounded(DATA_DEADLINE_MS)
					}),
				life.current()
			);
			if (!r.ok) {
				// A 401 that survives a forced token refresh (driveFetch) is a genuine
				// loss of access, not a stale-token blip. A 404 (the bound file is
				// gone) or a non-rate-limit 403 (permission withdrawn, storage full) is
				// PERMANENT: gate so the user reconnects to a fresh file, never loop it
				// as transient. Everything else (5xx, network) stays transient.
				if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
				const body = await r.text().catch(() => '');
				if (isPermanentDriveWrite(r.status, body)) {
					throw new SelfstoreError(
						'TARGET_GONE',
						`Drive backup unwritable (${r.status}): the file is gone or access was withdrawn.`
					);
				}
				throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive upload failed: ${r.status}`);
			}
			try {
				const data: { version?: string | number } = await r.json();
				return data.version != null ? String(data.version) : null;
			} catch {
				return null;
			}
		},
		async load(): Promise<Blob | null> {
			const fileId = await fileIdOf();
			if (!fileId) return null;
			const r = await driveFetch(
				auth,
				(token) =>
					fetch(`${DRIVE_FILES}/${fileId}?alt=media`, {
						headers: { Authorization: `Bearer ${token}` },
						signal: bounded(DATA_DEADLINE_MS)
					}),
				life.current()
			);
			// A failed read must never pass for an empty file: null tells the store
			// "nothing there", and a fresh connect would then overwrite the backup
			// this download merely failed to fetch. Only a 404 - the file is
			// genuinely gone - reads as empty; a 401 that survived driveFetch's
			// forced refresh is a real loss of access; anything else is a typed
			// transient failure (the sync legs retry it, connect flows surface it).
			if (r.status === 404) return null;
			if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
			if (!r.ok) {
				throw new SelfstoreError('TARGET_UNAVAILABLE', `Drive download failed: ${r.status}`);
			}
			return r.blob();
		},
		async stat(): Promise<string | null> {
			try {
				const fileId = await fileIdOf();
				if (!fileId) return null;
				const r = await driveFetch(
					auth,
					(token) =>
						fetch(`${DRIVE_FILES}/${fileId}?fields=version`, {
							headers: { Authorization: `Bearer ${token}` },
							signal: bounded(META_DEADLINE_MS)
						}),
					life.current()
				);
				if (!r.ok) return null;
				const data: { version?: string | number } = await r.json();
				return data.version != null ? String(data.version) : null;
			} catch {
				return null; // offline or token lapse: "cannot tell", never throws
			}
		},
		async isReady(): Promise<boolean> {
			try {
				await auth.token({ signal: life.current() });
				return true;
			} catch (e) {
				// A transient token failure means "not writable right now", not a lost
				// session: report false so the store retries. Only a genuine auth loss
				// propagates, so the boot path can raise the reconnect gate.
				if (isAuthExpired(e)) throw e;
				return false;
			}
		},
		async reconnect(): Promise<boolean> {
			return auth.reconnect();
		},
		async disconnect(): Promise<void> {
			await auth.forget();
			// Delete the remembered id only while it still points at this target's
			// file: after a backup switch the key already belongs to the new
			// target, and a late disconnect of the old one must not orphan it.
			const current = await kv.get<string>(FILE_ID_KEY);
			const own = await fileIdOf();
			if (!current || !own || current === own) await kv.del(FILE_ID_KEY);
		}
	};
}

/** First-time connect: authorize (a user gesture), then find-or-create the file.
 *  Returns the target, or null if the user cancelled the consent. */
export async function connect(opts: DriveOptions): Promise<BackupTarget | null> {
	if (!(await opts.auth.reconnect())) return null;
	const token = await opts.auth.token();
	let fileId = await opts.kv.get<string>(FILE_ID_KEY);
	if (!fileId) {
		fileId =
			(await findExistingFile(token, [opts.fileName])) ?? (await createFile(token, opts.fileName));
		await opts.kv.set(FILE_ID_KEY, fileId);
	}
	return makeTarget(opts);
}

/** Rebuild the target from a past session's saved connection (no UI), or null. */
export async function fromSession(opts: DriveOptions): Promise<BackupTarget | null> {
	return (await opts.kv.get<string>(FILE_ID_KEY)) ? makeTarget(opts) : null;
}

/** A read-only-intent preview of one specific (typically shared) file, before
 *  adopting it. Writes NOTHING to the KV: until the user confirms, the device's
 *  own backup wiring must stay untouched. */
export function preview(opts: DriveOptions, fileId: string): BackupTarget {
	return makeTarget(opts, fileId);
}

/** Adopt a specific (typically shared) file as this device's backup. Persists
 *  the file id, so next sessions restore it like any Drive backup. */
export async function adopt(opts: DriveOptions, fileId: string): Promise<BackupTarget> {
	await opts.kv.set(FILE_ID_KEY, fileId);
	return makeTarget(opts);
}

/** Find (or create) the user's own backup file, ignoring the currently adopted
 *  id (which may point at someone else's shared file). Reuses the live session
 *  when possible and only falls back to the consent popup. Adopts NOTHING: the
 *  caller decides whether to load the file or start it blank. Null when the
 *  consent is refused. */
export async function findOrCreateOwnFile(
	opts: DriveOptions
): Promise<{ fileId: string; created: boolean } | null> {
	let token: string;
	try {
		token = await opts.auth.token();
	} catch {
		if (!(await opts.auth.reconnect())) return null;
		token = await opts.auth.token();
	}
	const existing = await findExistingFile(token, [opts.fileName]);
	if (existing) return { fileId: existing, created: false };
	return { fileId: await createFile(token, opts.fileName), created: true };
}

/** Who a destination is held by, as far as it will say. */
export interface DriveAccount {
	/** The account's address, when Drive reports one. */
	email: string | null;
	/** Its display name, when Drive reports one. */
	name: string | null;
}

/** Which Google account the current session belongs to.
 *
 *  A destination named "Google Drive" is not an address: several accounts look
 *  alike, and a user who connected the wrong one has no way to tell from a
 *  brand name alone. This is the one call that lets a surface say WHICH.
 *
 *  Cheap (one metadata poke, allowed by the `drive.file` scope) but not free:
 *  the answer only changes when the session does, so a caller should ask on
 *  connect and on reconnect - not on every render. A destination that will not
 *  say answers nulls rather than throwing; a genuinely lost session throws
 *  AuthExpiredError like every other call here. */
export async function account(opts: { auth: DriveAuth }): Promise<DriveAccount> {
	const fields = encodeURIComponent('user(emailAddress,displayName)');
	const r = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_ABOUT}?fields=${fields}`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (!r.ok) throw new SelfstoreError('TARGET_UNAVAILABLE', `Drive about failed: ${r.status}`);
	const data: { user?: { emailAddress?: string; displayName?: string } } = await r.json();
	return {
		email: data.user?.emailAddress ?? null,
		name: data.user?.displayName ?? null
	};
}

/** One row of `listBackups()`: what Drive reports about a file the app can
 *  see. Whether the backup is encrypted is not here on purpose - that lives
 *  inside the file (inspect it, or remember it app-side); a listing must stay
 *  one cheap metadata call, never N downloads. */
export interface DriveBackupInfo {
	id: string;
	name: string;
	/** RFC 3339 timestamp of the last write, as Drive reports it. */
	modifiedTime: string | null;
	/** Size in bytes, when Drive reports one. */
	size: number | null;
}

/** List the files this app can see on the user's own Drive (the drive.file
 *  scope already narrows visibility to files the app created or was handed).
 *  `nameContains` narrows server-side; selfstore ships no naming convention -
 *  the app applies its own exact rules on what comes back (its backups, its
 *  internal files). Newest first. */
export async function listBackups(opts: {
	auth: DriveAuth;
	nameContains?: string;
}): Promise<DriveBackupInfo[]> {
	const clauses = ['trashed=false', "'me' in owners"];
	if (opts.nameContains) {
		const safe = opts.nameContains.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
		clauses.push(`name contains '${safe}'`);
	}
	const q = encodeURIComponent(clauses.join(' and '));
	const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,size)');
	type Page = {
		nextPageToken?: string;
		files?: { id: string; name: string; modifiedTime?: string; size?: string | number }[];
	};
	// Every page, not the first hundred: older backups fell out of the chooser.
	const files: NonNullable<Page['files']> = [];
	let pageToken = '';
	do {
		const next = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
		const r = await driveFetch(opts.auth, (token) =>
			fetch(
				`${DRIVE_FILES}?q=${q}&fields=${fields}&pageSize=100&orderBy=modifiedTime%20desc${next}`,
				{
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(META_DEADLINE_MS)
				}
			)
		);
		if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
		if (!r.ok) throw new SelfstoreError('TARGET_UNAVAILABLE', `Drive list failed: ${r.status}`);
		const data: Page = await r.json();
		files.push(...(data.files ?? []));
		pageToken = data.nextPageToken ?? '';
	} while (pageToken);
	return files.map((f) => ({
		id: f.id,
		name: f.name,
		modifiedTime: f.modifiedTime ?? null,
		size: f.size != null ? Number(f.size) : null
	}));
}

/** Create a brand-new empty backup file with this exact name and answer its
 *  id. Refuses when a non-trashed owned file already carries the name: Drive
 *  happily stores duplicate names, and a duplicate would poison every
 *  find-by-name reconnect that follows. Adopts nothing - the caller decides
 *  to attach it (typically with `wipe: true` so it starts blank). */
export async function createBackup(opts: {
	auth: DriveAuth;
	fileName: string;
}): Promise<{ fileId: string }> {
	const token = await opts.auth.token();
	const existing = await findExistingFile(token, [opts.fileName]);
	if (existing) {
		throw new SelfstoreError(
			'TARGET_WRITE_FAILED',
			`A file named "${opts.fileName}" already exists on Drive.`
		);
	}
	return { fileId: await createFile(token, opts.fileName) };
}

/** Delete a backup file from Drive, for good (not the trash: the file's data
 *  must actually be gone, not lingering). A 404 is success - deleting what is
 *  already gone is not an error. The caller owns the guard against deleting
 *  the currently attached file. */
export async function deleteBackup(opts: { auth: DriveAuth; fileId: string }): Promise<void> {
	const r = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_FILES}/${opts.fileId}`, {
			method: 'DELETE',
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (r.status === 404) return;
	if (!r.ok) throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive delete failed: ${r.status}`);
}

/** Rename a backup file (metadata only - the id, the content and every open
 *  target bound to it are untouched). Refuses when another owned file already
 *  carries the new name, for the same reason createBackup does: a duplicate
 *  poisons find-by-name. A 404 means the file is gone, not a success here. */
export async function renameBackup(opts: {
	auth: DriveAuth;
	fileId: string;
	fileName: string;
}): Promise<void> {
	const token = await opts.auth.token();
	const existing = await findExistingFile(token, [opts.fileName]);
	if (existing && existing !== opts.fileId) {
		throw new SelfstoreError(
			'TARGET_WRITE_FAILED',
			`A file named "${opts.fileName}" already exists on Drive.`
		);
	}
	if (existing === opts.fileId) return; // already this name: nothing to do
	const r = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_FILES}/${opts.fileId}?fields=id`, {
			method: 'PATCH',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: opts.fileName }),
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (!r.ok) throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive rename failed: ${r.status}`);
}

// --- Companion files: the Drive side of sharing ------------------------------
//
// Everything above operates on the user's OWN backup. Sharing needs a second
// kind of file: a companion the app creates NEXT TO the backup, publishes on a
// link, and tears down on its own schedule - a member's published copy, an
// invitation others read before they join.
//
// These four calls plus `secondary()` are that whole Drive side. They are here
// rather than in a consumer because every app that shares over Drive was
// writing them again, and getting the error protocol wrong on the way: a bare
// `throw new Error('Drive share failed: 403')` carries no code, so the store
// cannot tell a lost session from a bad moment, and the app cannot word it.
//
// What is deliberately NOT here: reading another account's file. The
// `drive.file` scope only sees files this app created or the user picked, so a
// member cannot fetch a link-shared copy from another Drive without either the
// Google Picker (a user gesture per file, plus a third-party script) or a relay
// the app hosts. Both are the app's decision, and one of them is a server -
// this library will not pick either for you. `attachPeer` takes whatever
// `load()` you can provide.

/** Create an EMPTY companion file in the user's Drive and answer its id.
 *
 *  Unlike `createBackup`, it does not refuse a duplicate name: several members
 *  of several groups can legitimately hold identically named copies, and the id
 *  is the handle everywhere. The caller remembers the id; nothing here does. */
export async function createCompanion(opts: {
	auth: DriveAuth;
	fileName: string;
}): Promise<{ fileId: string }> {
	return { fileId: await createFile(await opts.auth.token(), opts.fileName) };
}

/** Make a file readable by ANYONE holding its link - the capability-link model:
 *  the file carries ciphertext only, the key travels in the link's fragment, so
 *  the LINK is the capability and the recipient needs no Google account.
 *
 *  Idempotent from the caller's side: Drive accepts a second identical grant.
 *  Publish an ENCRYPTED file, always - this hands the bytes to whoever has the
 *  URL, including whoever it gets forwarded to. */
export async function share(opts: { auth: DriveAuth; fileId: string }): Promise<void> {
	const r = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_FILES}/${opts.fileId}/permissions?fields=id`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ role: 'reader', type: 'anyone' }),
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (!r.ok) throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive share failed: ${r.status}`);
}

/** Undo `share`: drop every link-reader grant, so the file is private again.
 *  Named grants (people invited individually) are left alone - this revokes the
 *  capability, not the invitations.
 *
 *  Call it BEFORE any plaintext rewrite of a file that was shared: a decrypted
 *  copy must never stay link-readable for even one save. A file already private
 *  is success, not an error. */
export async function unshare(opts: { auth: DriveAuth; fileId: string }): Promise<void> {
	const list = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_FILES}/${opts.fileId}/permissions?fields=${PERMISSION_FIELDS}`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (list.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (list.status === 404) return; // gone is private enough
	if (!list.ok) {
		throw new SelfstoreError('TARGET_UNAVAILABLE', `Drive permissions failed: ${list.status}`);
	}
	const data: { permissions?: { id: string; type: string }[] } = await list.json();
	for (const p of data.permissions ?? []) {
		if (p.type !== 'anyone') continue;
		const r = await driveFetch(opts.auth, (token) =>
			fetch(`${DRIVE_FILES}/${opts.fileId}/permissions/${p.id}`, {
				method: 'DELETE',
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(META_DEADLINE_MS)
			})
		);
		if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
		if (!r.ok && r.status !== 404) {
			throw new SelfstoreError('TARGET_WRITE_FAILED', `Drive revoke failed: ${r.status}`);
		}
	}
}

/** Which account OWNS a file - not which one this session belongs to (that is
 *  `account()`). Used to label a copy that lives on somebody else's Drive: a
 *  member's published copy is "Google Drive" for everyone, and only the owner's
 *  address says whose.
 *
 *  Best-effort by design: a file that will not say answers nulls rather than
 *  throwing, because a missing label must never break a sync round. A genuinely
 *  lost session still throws, like every other call here. */
export async function owner(opts: { auth: DriveAuth; fileId: string }): Promise<DriveAccount> {
	const fields = encodeURIComponent('owners(displayName,emailAddress)');
	const r = await driveFetch(opts.auth, (token) =>
		fetch(`${DRIVE_FILES}/${opts.fileId}?fields=${fields}`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(META_DEADLINE_MS)
		})
	);
	if (r.status === 401) throw new AuthExpiredError('Drive rejected the token (401).');
	if (!r.ok) return { email: null, name: null };
	const data: { owners?: { displayName?: string; emailAddress?: string }[] } = await r.json();
	const first = data.owners?.[0];
	return { email: first?.emailAddress ?? null, name: first?.displayName ?? null };
}

/** A read-WRITE target over one companion file, for a store mirror or replica.
 *
 *  `preview()` also binds a target to a given id, and its save() works - but its
 *  name says read-only and its `disconnect()` belongs to the primary
 *  connection: it calls `auth.forget()` and may drop the remembered backup id,
 *  which is right when the user is leaving Drive and catastrophic when they are
 *  only dropping a shared copy. This one detaches nothing but itself, and
 *  carries its own `kind` so a store that persists it never mistakes it for the
 *  primary destination.
 *
 *  Deleting the file is `deleteBackup({ auth, fileId })`; making it private
 *  again is `unshare`. Do both, in that order, when a member leaves. */
export function secondary(opts: { auth: DriveAuth; kv: KV }, fileId: string): BackupTarget {
	// No fileName: a target bound to an id never searches or creates by name, so
	// asking for one would be a required argument that is read nowhere - and the
	// first caller would have to invent a value to satisfy it.
	return {
		...makeTarget({ ...opts, fileName: '' }, fileId),
		kind: 'drive-companion',
		label: 'Google Drive (shared copy)',
		// The companion's life is its own: leaving a share must not forget the
		// Drive session the user's real backup still rides on.
		disconnect: async (): Promise<void> => {}
	};
}
