// The simple store: one call, sensible defaults, and the store owns the data.
//
//   const store = await selfstore('notes-app');
//   await store.put('todos', { id: 't1', text: 'hello' });
//   store.onChange(render);
//
// Convention over configuration: schema version 1, an IndexedDB cache named
// after the app (in-memory where IndexedDB does not exist, so tests and SSR
// just work), debounced auto-save, and the browser sync moments wired.
// Every default has an option; everything deeper lives on store.advanced -
// the full createLocalStore, same instance.
//
// One rule is enforced rather than documented: records need a non-empty
// string id (the merge identifies records by it), so put() throws a
// TypeError right away. The advanced pull-model store only logs - it cannot
// know which collections an app considers mergeable.

import {
	createLocalStore,
	type LocalStore,
	type LocalStoreState,
	type StoreError
} from '../persistence/store';
import {
	indexedDbCache,
	memoryCache,
	isLockableCache,
	type KV,
	type LocalCache
} from '../persistence/cache';
import type { BackupTarget } from '../persistence/target';
import type { StoreChange } from '../persistence/journal';
import type { StatusDescriptor } from '../persistence/status';
import type { SyncConfig } from '../sync';
import { idOf } from '../sync/merge';
import type { ConnectTargets, ResumeOffer } from '../flows/connect';
import type { BackupsManager } from '../backups/manager';
import type { Snapshot, SnapshotFile } from '../selfstore/types';
import { SelfstoreError } from '../selfstore/errors';
import { sha256Hex } from '../selfstore/digest';
import { toBytes, type FileBytes } from './bytes';
import { type PasswordPolicy } from '../selfstore';
import { asBytes, readBoxMeta, readBoxWithSync } from '../selfstore/box';
import { RESERVED_COLLECTION_PREFIX } from '../selfstore/types';
import { saveToDisk } from '../selfstore/targets/local';
import {
	account as driveAccount,
	connect as driveConnect,
	fromSession as driveFromSession,
	type DriveAuth
} from '../persistence/targets/drive';
import { gisDriveAuth } from '../persistence/targets/drive-auth-gis';
import {
	connect as fileConnect,
	fromSession as fileFromSession,
	isSupported as fileIsSupported
} from '../persistence/targets/file';
// WebDAV and S3 arrive on the gesture that uses them - see targets/servers.ts.
import {
	webdavConnect,
	webdavFromSession,
	s3Connect,
	s3FromSession
} from '../persistence/targets/servers';
import type { WebdavConfig } from '../persistence/targets/webdav';
import type { S3Config } from '../persistence/targets/s3';

/** A record as the simple store sees it: plain JSON with a string id (the id
 *  field name can be remapped per collection via `sync.ids`). */
export type SimpleRecord = Record<string, unknown>;

export type { FileBytes } from './bytes';

/** A file on its way into the store. Omit `id` to get the content hash, which
 *  is the id that makes the multi-device union safe - see `putFile`. */
export interface PutFileInput {
	/** Defaults to the SHA-256 of the bytes. */
	id?: string;
	/** Defaults to the id. Cosmetic: nothing keys on it. */
	name?: string;
	/** Defaults to 'application/octet-stream'. */
	mime?: string;
	bytes: FileBytes;
}

/** Unlock callback for the ultra-sensitive cacheLock mode: return the session
 *  secret - a password (Argon2id-derived) or an app-provided key (e.g. a passkey
 *  PRF result). Called at boot; called again with { failed: true } after a wrong
 *  secret so the app can re-prompt. Throw to abort the boot (user cancelled). */
export type CacheUnlock = (attempt: { failed: boolean }) => Promise<string | CryptoKey>;

/** Options - every one of them optional, the defaults carry a real app. */
export interface SimpleOptions {
	/** Your DATA schema version (default 1). Bump it together with `migrate`. */
	schema?: number;
	/** Upgrade a snapshot written by an older schema version. */
	migrate?: (fromVersion: number, snap: Snapshot) => Snapshot;
	/** Per-collection merge tuning (id field mapping, strategies). The default -
	 *  records keyed by `id`, later edit wins, deletes propagate - fits most apps. */
	sync?: SyncConfig;
	/**
	 * Google Drive, when this app uses it. Two shapes for two situations:
	 *
	 * `{ clientId }` is the whole wiring - the library builds the browser
	 * connection, keeps ONE session for the app (several would mean several
	 * consent screens), reuses its token across a reload, remembers which
	 * account holds the backup and hands that back to Google so the chooser
	 * stops appearing. Nothing else to write.
	 *
	 * A `DriveAuth` instead, for an app that gets its tokens elsewhere - a
	 * server broker holding a refresh token, a native shell.
	 *
	 * Either way, providing it here is also what lets a connected Drive backup
	 * restore itself on the next start.
	 */
	drive?: DriveAuth | { clientId: string; scope?: string };
	/** Where the working copy lives (default: IndexedDB named after the app;
	 *  in-memory when IndexedDB does not exist, e.g. tests or SSR). */
	cache?: LocalCache;
	/** Auto-save debounce in ms. */
	debounceMs?: number;
	/** Cross-tab coordination (default on in browsers). */
	multiTab?: boolean;
	/** Refuse to ever write or export a plaintext backup: connecting a
	 *  destination then demands a password (or a group). Off by default. */
	requireEncryption?: boolean;
	/** Reject a backup password weaker than this policy (length, character
	 *  classes) at protect()/addKey time. Preview the rules with
	 *  checkPasswordPolicy for a live UI hint. Omit for no policy. */
	passwordPolicy?: PasswordPolicy;
	/** Ultra-sensitive mode: seal the local cache under a key derived from a
	 *  secret held in memory (this callback), never on disk - so a copy of the
	 *  browser profile cannot read it. One unlock per session; branch it on the
	 *  app's existing login to leave the UX unchanged. Browser (IndexedDB) only. */
	cacheLock?: CacheUnlock;
	/** Wire tab focus / network return / interval / tab hide automatically
	 *  (default true in browsers). Pass false to drive syncing yourself. */
	autoSync?: boolean;
}

/** What connecting a destination did. 'merged': it already held a backup and
 *  both sides were folded together. 'started': it was empty, this device's data
 *  is now its content. 'manual': non-Chromium file fallback - offer
 *  downloadBackup() instead. 'cancelled': the user closed the picker/consent. */
export type ConnectOutcome = 'merged' | 'started' | 'manual' | 'cancelled';

export interface SimpleStore<
	S extends Record<string, SimpleRecord> = Record<string, SimpleRecord>
> {
	// --- Your data ---------------------------------------------------------
	/** Every record of a collection (treat as read-only; write via put/remove). */
	all<K extends keyof S & string>(collection: K): readonly S[K][];
	/** One record by id, or undefined. */
	get<K extends keyof S & string>(collection: K, id: string): S[K] | undefined;
	/** Insert or replace one record. The promise resolves once this device holds
	 *  the edit, so a reload right after keeps it; it does not wait for the
	 *  destination, and rejects when the device refuses the write (the edit then
	 *  stays in memory and the next save tries again). True of every write below.
	 *  Throws a TypeError when the record has no non-empty string id. */
	put<K extends keyof S & string>(collection: K, record: S[K]): Promise<void>;
	/** Insert or replace many records in one save. */
	putAll<K extends keyof S & string>(collection: K, records: S[K][]): Promise<void>;
	/** Delete one record by id (propagates to other devices). Unknown id: no-op. */
	remove<K extends keyof S & string>(collection: K, id: string): Promise<void>;
	/** Empty a collection (every removal propagates). */
	clear<K extends keyof S & string>(collection: K): Promise<void>;
	/** Called after any data change: your writes, another tab, another device,
	 *  a restore. Returns an unsubscribe. */
	onChange(fn: () => void): () => void;

	// --- Your files (bytes that ride along in the same backup) --------------
	/** Every file (treat as read-only; write via putFile/removeFile). */
	allFiles(): readonly SnapshotFile[];
	/** One file by id, or undefined. */
	getFile(id: string): SnapshotFile | undefined;
	/**
	 * Store bytes alongside the collections and return the file's id.
	 *
	 * Files are **immutable per id**. The multi-device merge unions them by id
	 * and has no clock to order two bodies, so when two devices hold DIFFERENT
	 * bytes under one id, one is kept and the other is dropped - with no
	 * conflict reported, because at that level there is nothing to compare.
	 *
	 * Hence the default id: the SHA-256 of the bytes. Different bytes land on
	 * different ids and the union keeps both, which is what makes a CRDT
	 * document (Yjs, Automerge) safe to carry here - store its UPDATES, let the
	 * union collect them, fold them at load. Tie a file's lifetime to a record
	 * so deleting the record tells you which files to remove.
	 *
	 * Naming the id yourself puts that rule in your hands: identical bytes
	 * under an existing id are a no-op, different bytes are refused with a
	 * TypeError. `{ replace: true }` does it anyway - right for a body only
	 * ever written on one device (a thumbnail, a rendered export), a silent
	 * loser as soon as two devices write it.
	 */
	putFile(file: PutFileInput, opts?: { replace?: boolean }): Promise<string>;
	/** Delete one file by id (propagates to other devices). Unknown id: no-op. */
	removeFile(id: string): Promise<void>;

	// --- Where it lives ----------------------------------------------------
	/** Connect Google Drive as the durable home. An existing backup there is
	 *  MERGED with this device (multi-device); an encrypted one needs its
	 *  password up front. PASSWORD_REQUIRED, DECRYPT_FAILED (wrong password) and
	 *  UNEXPECTEDLY_UNENCRYPTED (a password for a plain backup) are all thrown
	 *  before anything changes. Same rule for every connect below. */
	connectDrive(auth: DriveAuth, opts?: { password?: string }): Promise<ConnectOutcome>;
	/** Connect a disk file (File System Access; falls back to manual download,
	 *  where the password encrypts every downloaded copy). */
	connectFile(opts?: { password?: string }): Promise<ConnectOutcome>;
	/** Connect a WebDAV server (Nextcloud, ownCloud, your own). */
	connectWebdav(config: WebdavConfig, opts?: { password?: string }): Promise<ConnectOutcome>;
	/** Connect an S3-compatible bucket you control (Amazon S3, R2, B2, MinIO). */
	connectS3(config: S3Config, opts?: { password?: string }): Promise<ConnectOutcome>;
	/** Connect any custom BackupTarget with the same merge semantics. */
	connectTarget(target: BackupTarget, opts?: { password?: string }): Promise<ConnectOutcome>;
	/** Back to device-only (the destination keeps its last backup). */
	disconnect(): Promise<void>;

	// --- Backup copy (replica) ---------------------------------------------
	/** Also write the same encrypted backup to this second destination on
	 *  every save. A broken copy never gates the store (state.replicas). */
	addReplica(target: BackupTarget, opts?: { id?: string }): string;
	/** Stop writing the copy (the destination keeps its last backup). */
	removeReplica(id: string): void;

	// --- Protection & the two gate gestures --------------------------------
	/** Encrypt the durable backup end to end with this password (reversible). */
	protect(password: string): Promise<void>;
	/** Remove the backup password. */
	unprotect(): Promise<void>;
	/** status.action === 'unlock': supply the password to resume. */
	unlock(password: string): Promise<boolean>;
	/** status.action === 'reconnect': re-run the destination's auth gesture. */
	reconnect(): Promise<boolean>;

	// --- Portable backups ---------------------------------------------------
	/** The portable backup file (a real ZIP; encrypted when protect() is on).
	 *
	 *  `{ plaintext: true }` asks for a READABLE copy of a protected store: the
	 *  same ZIP with `selfstore.json` in the clear, which any tool can open and
	 *  git can diff. It is the answer to "can I actually get my data out", and
	 *  it costs nothing: the store, its password and its destination are
	 *  untouched, so the real backup stays encrypted. Before this, the only way
	 *  out was `unprotect()`, which rewrites the destination and leaves it
	 *  readable until you remember to undo it.
	 *
	 *  Refused while locked (there is nothing readable to write), and refused on
	 *  a store created with `requireEncryption` - that flag means this store
	 *  never produces cleartext, and an escape hatch would make it a lie. */
	exportBackup(opts?: { plaintext?: boolean }): Promise<Blob>;
	/** Download the backup (also resolves the 'manual' file mode's pending flag).
	 *  False when the user closed the save dialog: nothing was written, the
	 *  pending flag stands, and the app must not record a backup. */
	downloadBackup(filename?: string): Promise<boolean>;
	/** Load a backup file into this store, replacing the local data (removals
	 *  propagate like edits). Throws PASSWORD_REQUIRED / DECRYPT_FAILED.
	 *
	 *  A backup another app wrote is refused (FOREIGN_BACKUP) when it holds none
	 *  of the collections that have records here: importing it would only empty
	 *  them. `apps` replaces that rule with a list: only a backup written by this
	 *  app or by one of those names is accepted (`[]` for this app alone). */
	importBackup(
		file: Blob | Uint8Array,
		opts?: { password?: string; apps?: readonly string[] }
	): Promise<void>;

	// --- Observability ------------------------------------------------------
	/** Headless status: { state, severity, action, labelKey } - map labelKey to
	 *  your own copy. */
	readonly status: StatusDescriptor;
	/** The last problem: { code, labelKey, message } - show labelKey, log message. */
	readonly error: StoreError | null;
	/** The full underlying state (advanced reads: journal, peers, mode...). */
	readonly state: LocalStoreState;
	/** Fires on any state change (status flips included) - for framework bindings. */
	subscribe(fn: () => void): () => void;

	// --- Lifecycle ----------------------------------------------------------
	/** Save now (called for you on tab hide when autoSync is on). */
	flush(): Promise<void>;
	/** Converge with the destination now (a user gesture like pull-to-refresh). */
	sync(): Promise<void>;
	/** Drop timers and listeners (tests, SPA teardown). */
	dispose(): void;

	/** The escape hatch: the full advanced store this simple one is built on -
	 *  peers, groups, custom strategies, everything (see selfstore/advanced). */
	readonly advanced: LocalStore;

	/** The attachment point for 'selfstore/flows': the engine plus the cache KV
	 *  and backup file name a flow needs to build destination targets. Apps on
	 *  the advanced store hand a flow the same three by themselves. */
	readonly flowHost: { engine: LocalStore; kv: KV; backupName: string };

	/** Who holds the destination, when it is known - the Google address behind a
	 *  Drive backup. Learned on connect and remembered across sessions, so a
	 *  surface can NAME the destination ("Google Drive" is not an address) and a
	 *  re-grant can skip the account chooser. Null for a file, or before a first
	 *  connect. Reading it costs nothing: no call goes out. */
	readonly account: string | null;

	/** The destination this device already used, ready to hand to a connect flow
	 *  as `options.resume` - so a returning visitor is offered "reopen my backup"
	 *  ahead of the plain destinations, instead of re-deriving a decision the
	 *  library already has on file. Null when there is nothing to resume. */
	resumeOffer(): ResumeOffer | null;

	/**
	 * The several-backups manager for this store's destination, or null when
	 * there is nothing to manage several of (no Drive configured).
	 *
	 * The port under it - list, open by id, create, rename, delete - was the last
	 * thing an app still assembled from the session the store had built, and the
	 * one place it could pick the wrong file id. Built once and remembered; the
	 * backups module is imported on demand, so an app that never asks does not
	 * carry it.
	 */
	backups(): Promise<BackupsManager | null>;

	/**
	 * The destinations this store can offer, ready for a connect flow or widget:
	 * Drive first when the app configured it, a file always.
	 *
	 * Consumers were assembling this by hand from the very session the store
	 * built - and the order and the "no client id means no Drive card" rule were
	 * rediscovered each time. An app wanting a different offer (a WebDAV server,
	 * its own target) still writes its own object; this is the default, not a
	 * ceiling.
	 */
	destinations(): ConnectTargets;
}

/** The id path a collection's records are keyed by, as the merge engine reads it. */
const idPathOf = (sync: SyncConfig | undefined, collection: string): string =>
	sync?.ids?.[collection] ?? sync?.idField ?? 'id';

/** A record's id, read at the same path the merge engine reads it: a nested
 *  `sync.ids` path written one way and read another made an edit add a row. */
const recordId = (
	sync: SyncConfig | undefined,
	collection: string,
	record: unknown
): string | null => idOf(sync ?? {}, collection, record);

function requireStringId(
	sync: SyncConfig | undefined,
	record: SimpleRecord,
	collection: string
): string {
	const id = recordId(sync, collection, record);
	if (id === null || id.length === 0) {
		const field = idPathOf(sync, collection);
		throw new TypeError(
			`selfstore: a record in "${collection}" needs a non-empty STRING "${field}" ` +
				`(got ${JSON.stringify(id)}). String ids are what the multi-device merge keys on; ` +
				`map another field with { sync: { ids: { ${collection}: 'yourField' } } }.`
		);
	}
	return id;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** True when a browser IndexedDB is available (SSR and plain Node lack it). */
function hasIndexedDb(): boolean {
	return typeof indexedDB !== 'undefined';
}

/** Told apart by shape: a DriveAuth mints tokens, a `{ clientId }` asks us to. */
function isDriveAuth(v: SimpleOptions['drive']): v is DriveAuth {
	return !!v && typeof (v as DriveAuth).token === 'function';
}

/** Where the connected Drive address is kept, per app: it is what stops Google
 *  asking WHICH account at every re-grant. An address is not a secret, and a
 *  browser that refuses storage simply gets the chooser back. */
const driveAccountKey = (app: string): string => `selfstore.drive.account.${app}`;

function localStore<T>(job: (store: Storage) => T): T | undefined {
	try {
		const store = globalThis.localStorage;
		return store ? job(store) : undefined;
	} catch {
		return undefined;
	}
}

function rememberedDriveAccount(app: string): string | undefined {
	return localStore((s) => s.getItem(driveAccountKey(app))) ?? undefined;
}

/** Learn the account behind a live Drive session, best-effort and once: it feeds
 *  the next re-grant's hint, and any surface that wants to name the destination. */
async function learnDriveAccount(app: string, auth: DriveAuth): Promise<void> {
	try {
		const who = await driveAccount({ auth });
		if (who.email) localStore((s) => s.setItem(driveAccountKey(app), who.email!));
	} catch {
		// A destination that will not say costs the hint, never the connection.
	}
}

/**
 * The same connection, which learns whose it is the first time it hands out a
 * token.
 *
 * Learning it took an explicit connect, so anyone whose backup was attached
 * before this existed - or attached in another session - kept a destination
 * with no name on it: the panel said "Google Drive" where it could have said
 * which one, and the offer to reopen that backup had no address to show, which
 * is most of what makes it recognisable.
 *
 * It cannot simply be asked for at start-up: reading the account needs a token,
 * and asking for a token with no user gesture behind it opens a popup the
 * browser blocks. So it rides along instead - every token this app obtains,
 * whatever asked for it, teaches it the address at no cost. Once known, nothing
 * is called again.
 */
function selfNaming(app: string, auth: DriveAuth): DriveAuth {
	let learning: Promise<void> | null = null;
	const learn = (): void => {
		if (learning || rememberedDriveAccount(app)) return;
		learning = learnDriveAccount(app, auth);
	};
	return {
		async token(opts) {
			const value = await auth.token(opts);
			learn();
			return value;
		},
		async reconnect() {
			const ok = await auth.reconnect();
			if (ok) learn();
			return ok;
		},
		forget: () => auth.forget()
	};
}

/** The schema version a backup's sidecar names: 0 for a copy that carries
 *  none (written by another tool), as a remote converge reads it. */
function schemaVersionOf(sidecar: unknown): number {
	if (typeof sidecar !== 'object' || sidecar === null) return 0;
	const v = (sidecar as { schemaVersion?: unknown }).schemaVersion;
	return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0;
}

/** The app that wrote a backup, when it is not `app`. A header that does not
 *  say accuses no one. */
async function otherWriter(bytes: Uint8Array, app: string): Promise<string | null> {
	const writer: unknown = (await readBoxMeta(bytes)).app;
	return typeof writer === 'string' && writer !== '' && writer !== app ? writer : null;
}

const foreignBackup = (writer: string, app: string): SelfstoreError =>
	new SelfstoreError(
		'FOREIGN_BACKUP',
		`importBackup(): this backup was written by app "${writer}", not "${app}". Nothing was replaced.`
	);

/** Whether replacing `held` by `incoming` would only empty it: there are
 *  records here, and not one of their collections exists over there. */
function onlyEmpties(
	held: Record<string, unknown[]>,
	incoming: Record<string, unknown[]>
): boolean {
	const names = Object.keys(held).filter((name) => held[name].length > 0);
	return names.length > 0 && !names.some((name) => Object.hasOwn(incoming, name));
}

/** The app's own collections, without the library's `__*` bookkeeping. */
function withoutReserved(collections: Snapshot['collections']): Snapshot['collections'] {
	return Object.fromEntries(
		Object.entries(collections).filter(([name]) => !name.startsWith(RESERVED_COLLECTION_PREFIX))
	);
}

/**
 * Open (or create) the app's local store. Awaits the initial load, so the
 * returned store is ready: data readable, destination restored, first converge
 * done. See SimpleOptions for the defaults.
 */
export async function selfstore<
	S extends Record<string, SimpleRecord> = Record<string, SimpleRecord>
>(app: string, options: SimpleOptions = {}): Promise<SimpleStore<S>> {
	if (typeof app !== 'string' || app.length === 0) {
		throw new TypeError('selfstore: pass your app name, e.g. selfstore("my-app").');
	}

	// The one copy of the data. The engine pulls it on save (gather) and pushes
	// into it on restores/folds (apply); the facade's mutators edit it in place
	// copy-on-write and schedule a save.
	let collections: Record<string, SimpleRecord[]> = {};
	// Binary files: written through putFile/removeFile, and carried untouched
	// through every save, backup and merge whoever wrote them.
	let files: SnapshotFile[] = [];

	const dataSubs = new Set<() => void>();
	// One subscriber that throws must not stop the others, nor the save that
	// follows: the edit is already in memory and would be lost on restart. Its
	// error is rethrown on its own task, so it still reaches the console.
	const emitData = (): void =>
		dataSubs.forEach((fn) => {
			try {
				fn();
			} catch (error) {
				setTimeout(() => {
					throw error;
				});
			}
		});

	const cache =
		options.cache ??
		(hasIndexedDb()
			? indexedDbCache(app, options.cacheLock ? { lock: true } : undefined)
			: memoryCache());
	const backupName = `${app}.zip`;
	// connectDrive() remembers the auth so a later restoreTarget can use it even
	// when options.drive was not provided up front (same session only).
	//
	// `{ clientId }` is the whole wiring done here rather than in every app: ONE
	// session (several would mean several consent screens), a token that survives
	// a reload, and the account remembered so Google stops asking which one. Each
	// of those was a separate decision every consumer had to discover; the app
	// that wrote them by hand hit all three as bugs first.
	/** Built at most once: two managers over one destination would each hold
	 *  their own idea of which file is active. */
	let backupsManager: BackupsManager | null = null;
	// Wrapped whichever shape it came in as: an app that mints its own tokens
	// (a server broker, a native shell) has the same nameless-destination
	// problem, and the wrapper only ever rides along on a token already granted.
	let driveAuth: DriveAuth | null = isDriveAuth(options.drive)
		? selfNaming(app, options.drive)
		: options.drive
			? selfNaming(
					app,
					gisDriveAuth({
						clientId: options.drive.clientId,
						scope: options.drive.scope,
						persist: 'session',
						hint: () => rememberedDriveAccount(app)
					})
				)
			: null;

	// Ultra-sensitive: unlock the cache before the store hydrates from it. One
	// prompt per session, driven by the app (branch it on an existing login to
	// keep the UX unchanged). A wrong secret re-prompts; throw to abort.
	if (options.cacheLock && isLockableCache(cache)) {
		let failed = false;
		while (!(await cache.unlock(await options.cacheLock({ failed })))) failed = true;
	}

	const schema = options.schema ?? 1;
	const store = createLocalStore({
		app,
		schemaVersion: schema,
		gather: (): Snapshot => structuredClone({ collections, files }),
		apply: (snap: Snapshot): void => {
			collections = (snap.collections ?? {}) as Record<string, SimpleRecord[]>;
			files = snap.files ?? [];
			emitData();
		},
		migrate: options.migrate,
		sync: options.sync,
		cache,
		debounceMs: options.debounceMs,
		multiTab: options.multiTab,
		requireEncryption: options.requireEncryption,
		passwordPolicy: options.passwordPolicy,
		restoreTarget: async (kind) => {
			if (kind === 'drive' && driveAuth) {
				return driveFromSession({ auth: driveAuth, kv: cache.kv, fileName: backupName });
			}
			if (kind === 'file') return fileFromSession({ kv: cache.kv });
			if (kind === 'webdav') return webdavFromSession({ kv: cache.kv });
			if (kind === 's3') return s3FromSession({ kv: cache.kv });
			return null;
		}
	});

	await store.init();

	// A degraded file mode is a verdict about the BROWSER, but it was persisted
	// like a property of the data: every later session re-read the word without
	// ever asking again. One session that could not open a picker - a browser
	// that ships the API and refuses it, a call made a moment too late, a user on
	// another browser that day - then pinned download-only mode forever, on a
	// Chromium perfectly able to hold a file, with no way back.
	//
	// Nothing writes this word except a picker that could not deliver, so a
	// browser that CAN deliver makes it stale. Re-examined here, in the layer
	// that wrote it. Dropping to 'device' is the honest state: manual mode had
	// already released the durable target, so there is nothing to detach - only
	// a stale claim to stop repeating, and a destination the host can offer again.
	// A protected mode is kept: detaching would drop its password unasked.
	if (store.state.targetKind === 'file-manual' && !store.state.encrypted && fileIsSupported()) {
		await store.detachTarget();
	}

	// Auto-wired sync moments (Spring-Boot-style autoconfiguration): tab focus,
	// network return, a slow interval, and save-on-hide. Opt out with
	// { autoSync: false } to drive these yourself.
	const teardown: (() => void)[] = [];
	if (
		options.autoSync !== false &&
		typeof document !== 'undefined' &&
		typeof window !== 'undefined'
	) {
		const onVisibility = (): void => {
			if (document.visibilityState === 'hidden') void store.flush();
			else void store.syncIfStale('focus');
		};
		const onOnline = (): void => void store.syncIfStale('online');
		const onPageHide = (): void => void store.flush();
		const interval = setInterval(() => {
			if (document.visibilityState === 'visible') void store.syncIfStale('interval');
		}, 5 * 60_000);
		document.addEventListener('visibilitychange', onVisibility);
		window.addEventListener('online', onOnline);
		window.addEventListener('pagehide', onPageHide);
		teardown.push(() => {
			clearInterval(interval);
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('online', onOnline);
			window.removeEventListener('pagehide', onPageHide);
		});
	}

	function mutate(
		collection: string,
		next: SimpleRecord[],
		change: { put?: SimpleRecord[]; remove?: string[] }
	): Promise<void> {
		collections = { ...collections, [collection]: next };
		// Recorded before the subscribers run: one that writes in turn comes after.
		const recorded = store.record({ collections: { [collection]: change } });
		emitData();
		return recorded;
	}

	function mutateFiles(
		next: SnapshotFile[],
		change: NonNullable<StoreChange['files']>
	): Promise<void> {
		files = next;
		const recorded = store.record({ files: change });
		emitData();
		return recorded;
	}

	/** The ids of a collection, as the journal names what an edit removes. */
	const idsIn = (collection: string, rows: SimpleRecord[]): string[] =>
		rows
			.map((r) => recordId(options.sync, collection, r))
			.filter((id): id is string => id !== null);

	/** What replacing everything by `next` changes: all of it put, the rest removed. */
	function replacement(
		next: Record<string, SimpleRecord[]>,
		nextFiles: SnapshotFile[]
	): StoreChange {
		const names = new Set([...Object.keys(collections), ...Object.keys(next)]);
		const kept = new Set(nextFiles.map((f) => f.id));
		return {
			collections: Object.fromEntries(
				[...names].map((name) => {
					const put = next[name] ?? [];
					const stays = new Set(idsIn(name, put));
					const remove = idsIn(name, collections[name] ?? []).filter((id) => !stays.has(id));
					return [name, { put, remove }];
				})
			),
			files: { put: nextFiles, remove: files.map((f) => f.id).filter((id) => !kept.has(id)) }
		};
	}

	async function connectTarget(
		target: BackupTarget,
		opts: { password?: string } = {}
	): Promise<ConnectOutcome> {
		const info = await store.inspectTarget(target, opts);
		if (info.hasBackup) {
			// Another app's backup is refused BEFORE the password question: asking
			// first teaches the user their password "does not work" on a file that
			// was never this app's to open.
			if (info.app !== null && info.app !== store.app) {
				throw new SelfstoreError(
					'FOREIGN_BACKUP',
					`This destination holds a backup written by app "${info.app}", not "${store.app}". Open it in its own application, or pick another file.`
				);
			}
			// Fail before attaching: an encrypted backup without its password would
			// otherwise attach locked, which is a support case, not an outcome.
			if (info.encrypted && !opts.password) {
				throw new SelfstoreError(
					'PASSWORD_REQUIRED',
					'This destination holds an encrypted backup: pass its password to connect.'
				);
			}
			if (!info.encrypted && opts.password) {
				throw new SelfstoreError(
					'UNEXPECTEDLY_UNENCRYPTED',
					'This destination holds an unencrypted backup: connect without a password, then protect() it.'
				);
			}
			await store.attachTarget(target, { password: opts.password ?? null, strategy: 'merge' });
			return 'merged';
		}
		await store.attachTarget(target, {
			password: opts.password ?? null,
			strategy: 'replace-remote'
		});
		return 'started';
	}

	const simple: SimpleStore<S> = {
		all<K extends keyof S & string>(collection: K): readonly S[K][] {
			return (collections[collection] ?? []) as S[K][];
		},
		get<K extends keyof S & string>(collection: K, id: string): S[K] | undefined {
			return (collections[collection] ?? []).find(
				(r) => recordId(options.sync, collection, r) === id
			) as S[K] | undefined;
		},
		put<K extends keyof S & string>(collection: K, given: S[K]): Promise<void> {
			// A copy, so a later change to the caller's object cannot alter the
			// stored record behind the store's back.
			const record = structuredClone(given);
			const id = requireStringId(options.sync, record, collection);
			const rows = collections[collection] ?? [];
			const at = rows.findIndex((r) => recordId(options.sync, collection, r) === id);
			return mutate(
				collection,
				at === -1 ? [...rows, record] : rows.map((r, i) => (i === at ? record : r)),
				{ put: [record] }
			);
		},
		putAll<K extends keyof S & string>(collection: K, given: S[K][]): Promise<void> {
			const records = structuredClone(given);
			const ids = records.map((r) => requireStringId(options.sync, r, collection));
			const rows = [...(collections[collection] ?? [])];
			const byId = new Map<string | null, number>();
			rows.forEach((r, i) => byId.set(recordId(options.sync, collection, r), i));
			// The LAST occurrence of an id in one batch wins, as a later put would.
			records.forEach((r, i) => {
				const at = byId.get(ids[i]);
				if (typeof at === 'number') rows[at] = r;
				else byId.set(ids[i], rows.push(r) - 1);
			});
			return mutate(collection, rows, { put: records });
		},
		remove<K extends keyof S & string>(collection: K, id: string): Promise<void> {
			const rows = collections[collection] ?? [];
			const next = rows.filter((r) => recordId(options.sync, collection, r) !== id);
			return next.length === rows.length
				? Promise.resolve()
				: mutate(collection, next, { remove: [id] });
		},
		clear<K extends keyof S & string>(collection: K): Promise<void> {
			const rows = collections[collection] ?? [];
			if (rows.length === 0) return Promise.resolve();
			return mutate(collection, [], { remove: idsIn(collection, rows) });
		},
		onChange(fn: () => void): () => void {
			dataSubs.add(fn);
			return () => dataSubs.delete(fn);
		},

		allFiles(): readonly SnapshotFile[] {
			return files;
		},
		getFile(id: string): SnapshotFile | undefined {
			return files.find((f) => f.id === id);
		},
		async putFile(file: PutFileInput, opts: { replace?: boolean } = {}): Promise<string> {
			const bytes = await toBytes(file.bytes);
			const id = file.id ?? (await sha256Hex(bytes));
			if (typeof id !== 'string' || id.length === 0) {
				throw new TypeError(
					`selfstore: a file needs a non-empty STRING id (got ${JSON.stringify(file.id)}), ` +
						`or omit it to get the content hash.`
				);
			}
			const at = files.findIndex((f) => f.id === id);
			// Same bytes under the same id is the normal case for a content id -
			// re-putting an unchanged body must not schedule a save.
			if (at !== -1 && !opts.replace) {
				if (sameBytes(files[at].bytes, bytes)) return id;
				throw new TypeError(
					`selfstore: file "${id}" already holds different bytes. Files are immutable per id ` +
						`because the multi-device merge unions them by id and cannot order two bodies: ` +
						`the other device's copy would be dropped in silence. Omit the id to get a ` +
						`content-addressed one, or pass { replace: true } if this file is only ever ` +
						`written on one device.`
				);
			}
			const entry: SnapshotFile = {
				id,
				name: file.name ?? id,
				mime: file.mime ?? 'application/octet-stream',
				bytes
			};
			await mutateFiles(
				at === -1 ? [...files, entry] : files.map((f, i) => (i === at ? entry : f)),
				{ put: [entry] }
			);
			return id;
		},
		removeFile(id: string): Promise<void> {
			const next = files.filter((f) => f.id !== id);
			return next.length === files.length ? Promise.resolve() : mutateFiles(next, { remove: [id] });
		},

		async connectDrive(auth: DriveAuth, opts?: { password?: string }): Promise<ConnectOutcome> {
			driveAuth = auth;
			const target = await driveConnect({ auth, kv: cache.kv, fileName: backupName });
			if (!target) return 'cancelled';
			const outcome = await connectTarget(target, opts);
			// Learn WHICH account now that there is a session: it is the hint that
			// keeps the chooser away next time, and the name a panel can show. Not
			// awaited into the outcome - a slow metadata call must not delay the
			// connect the user is waiting on.
			if (outcome !== 'cancelled') void learnDriveAccount(app, auth);
			return outcome;
		},
		async connectFile(opts?: { password?: string }): Promise<ConnectOutcome> {
			// Asked twice on purpose: the first call answers from what the browser
			// exposes, the second from what it did when actually asked. A browser
			// that ships the picker and then refuses it only tells us so here.
			if (fileIsSupported()) {
				const target = await fileConnect({ kv: cache.kv, fileName: backupName });
				if (target) return connectTarget(target, opts);
				if (fileIsSupported()) return 'cancelled';
			}
			await store.setManualFile(opts);
			return 'manual';
		},
		async connectWebdav(
			config: WebdavConfig,
			opts?: { password?: string }
		): Promise<ConnectOutcome> {
			const target = await webdavConnect({ kv: cache.kv, config });
			if (!target) {
				throw new SelfstoreError(
					'TARGET_UNAVAILABLE',
					'The WebDAV server did not answer (URL, credentials or CORS).'
				);
			}
			return connectTarget(target, opts);
		},
		async connectS3(config: S3Config, opts?: { password?: string }): Promise<ConnectOutcome> {
			const target = await s3Connect({ kv: cache.kv, config });
			if (!target) {
				throw new SelfstoreError(
					'TARGET_UNAVAILABLE',
					'The S3 endpoint did not answer (endpoint, credentials or CORS).'
				);
			}
			return connectTarget(target, opts);
		},
		connectTarget,
		disconnect: () => store.detachTarget(),
		addReplica: (target, opts) => store.attachReplica(target, opts),
		removeReplica: (id) => store.detachReplica(id),

		protect: (password: string) => store.setEncryption(password),
		unprotect: () => store.setEncryption(null),
		unlock: (password: string) => store.unlock(password),
		reconnect: () => store.reconnect(),

		exportBackup: (opts?: { plaintext?: boolean }) => store.exportBlob(opts),
		async downloadBackup(filename?: string): Promise<boolean> {
			const written = await saveToDisk(await store.exportBlob(), filename ?? backupName);
			// Clearing the pending flag on a cancelled dialog would drop the very
			// nudge that asks for the file the user still does not have.
			if (written) store.markDownloaded();
			return written;
		},
		async importBackup(
			file: Blob | Uint8Array,
			opts?: { password?: string; apps?: readonly string[] }
		): Promise<void> {
			const bytes = await asBytes(file);
			const writer = await otherWriter(bytes, app);
			if (writer && opts?.apps && !opts.apps.includes(writer)) throw foreignBackup(writer, app);
			// Judged by the schema that wrote it, as a remote copy is: a newer one
			// is refused, an older one is migrated BEFORE it replaces anything,
			// since the next save stamps the current version over it for good.
			const { snapshot, sidecar } = await readBoxWithSync(bytes, opts?.password);
			const fromVersion = schemaVersionOf(sidecar);
			if (fromVersion > schema) {
				throw new SelfstoreError(
					'SCHEMA_TOO_NEW',
					`Backup written by schema v${fromVersion}; this app reads v${schema}. Update the app.`
				);
			}
			// Reserved bookkeeping collections are stripped; removals then
			// propagate because the next save diffs against the sync meta.
			const read = { collections: withoutReserved(snapshot.collections), files: snapshot.files };
			const snap =
				options.migrate && fromVersion < schema ? options.migrate(fromVersion, read) : read;
			const next = (snap.collections ?? {}) as Record<string, SimpleRecord[]>;
			if (writer && !opts?.apps && onlyEmpties(collections, next)) {
				throw foreignBackup(writer, app);
			}
			const nextFiles = snap.files ?? [];
			const change = replacement(next, nextFiles);
			collections = next;
			files = nextFiles;
			const recorded = store.record(change);
			emitData();
			await recorded;
		},

		get status(): StatusDescriptor {
			return store.state.status;
		},
		get error(): StoreError | null {
			return store.state.lastError;
		},
		get state(): LocalStoreState {
			return store.state;
		},
		subscribe: (fn: () => void) => store.subscribe(fn),

		flush: () => store.flush(),
		async sync(): Promise<void> {
			await store.syncNow();
		},
		dispose(): void {
			teardown.forEach((fn) => fn());
			teardown.length = 0;
			store.dispose();
		},

		advanced: store,

		flowHost: { engine: store, kv: cache.kv, backupName },

		get account(): string | null {
			return rememberedDriveAccount(app) ?? null;
		},

		async backups(): Promise<BackupsManager | null> {
			if (!driveAuth) return null;
			backupsManager ??= await (async () => {
				const { createBackupsManager, driveBackupsHost } = await import('../backups/manager-drive');
				return createBackupsManager({
					store,
					kv: cache.kv,
					host: driveBackupsHost({ auth: driveAuth!, kv: cache.kv, fileName: backupName }),
					naming: { canonicalName: backupName }
				});
			})();
			return backupsManager;
		},

		destinations(): ConnectTargets {
			// Drive first when there is one: it is the answer that follows a user
			// from device to device. A file always, for whoever wants no account.
			return driveAuth ? { drive: driveAuth, file: true } : { file: true };
		},

		resumeOffer(): ResumeOffer | null {
			const detail = rememberedDriveAccount(app);
			if (!driveAuth || !detail) return null;
			const auth = driveAuth;
			return {
				kind: 'drive',
				detail,
				// Reopening is not searching: fromSession takes the file id already
				// remembered, where a fresh connect resolves by name and could land on
				// another file carrying the same one.
				connect: () => driveFromSession({ auth, kv: cache.kv, fileName: backupName })
			};
		}
	};

	return simple;
}
