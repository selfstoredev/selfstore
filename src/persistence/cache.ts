// The working store behind createLocalStore: the app's data always lives here
// so a refresh never loses it. Swappable interface - indexedDbCache(name) in
// the browser, memoryCache() in tests and SSR.
//
// Collections, file blobs and file names are encrypted at rest under a
// non-extractable device key kept in the same database (cache-crypto.ts). The small kv
// bookkeeping (sync metadata, journal) stays in the clear - it is not the
// sensitive payload.

import { openDB, type IDBPDatabase } from 'idb';
import { seal, unseal, isEnvelope, newDeviceKey, type EncEnvelope } from './cache-crypto';
import { SelfstoreError } from '../selfstore/errors';
import type { CacheKdf } from './cache-lock';
import { decodeBatch, encodeBatch, type CacheJournal, type JournalBatch } from './journal';

/** A binary attachment kept as a real Blob. */
export interface CachedFile {
	id: string;
	name: string;
	mime: string;
	blob: Blob;
}

/** A tiny async key/value space for the store's bookkeeping. */
export interface KV {
	get<T = unknown>(key: string): Promise<T | undefined>;
	set(key: string, value: unknown): Promise<void>;
	del(key: string): Promise<void>;
}

export interface LocalCache {
	readonly kv: KV;
	/** A key/value space whose VALUES are sealed under the same key as the
	 *  payload (the device key, or the session secret of a locked cache): for
	 *  the bookkeeping that is itself a secret - a share key, a mailbox id, an
	 *  invitation capability. A locked cache rejects it with PASSWORD_REQUIRED
	 *  until unlock(). Optional: a cache with nothing at rest has no need of it. */
	readonly sealedKv?: KV;
	/** Where edits are written at once, ahead of the next snapshot. Optional:
	 *  without it an edit is on the device only once the debounced save ran. */
	readonly journal?: CacheJournal;
	/** Load the persisted collections + files, or null if nothing was ever saved. */
	load(): Promise<{ collections: Record<string, unknown[]>; files: CachedFile[] } | null>;
	/** Overwrite the collections snapshot (small; written on every change). */
	saveCollections(collections: Record<string, unknown[]>): Promise<void>;
	/** Reconcile the file store: add new blobs, drop removed ones. A known id
	 *  is rewritten when its Blob is not the one this cache last loaded or
	 *  wrote for it, which is how a replaced body reaches the disk. */
	saveFiles(files: CachedFile[]): Promise<void>;
	/** Wipe every locally-stored byte (the "forget me on this device" action). */
	clear(): Promise<void>;
	/** Ask the platform to make storage persistent (not evicted). Best-effort;
	 *  optional because only browser-backed caches have the concept. */
	requestPersistent?(): Promise<boolean>;
}

/** A cache whose payload seal key is not on disk but supplied per session from
 *  a secret held in memory (a password, or an app-provided key such as a passkey
 *  PRF). Until unlock() succeeds each session, load()/save*() reject with
 *  PASSWORD_REQUIRED. Defeats a full-profile copy, which a device key cannot -
 *  see indexedDbCache(name, { lock: true }). */
export interface LockableCache extends LocalCache {
	/** Supply the session secret. A string is Argon2id-derived (the salt is
	 *  persisted in the clear); a CryptoKey is used as-is. Returns false when it
	 *  does not open existing data - the cache stays locked. The first secret on
	 *  an empty cache sets the lock. */
	unlock(secret: string | CryptoKey): Promise<boolean>;
	/**
	 * Change the secret that seals this cache, in place: re-derive the key (a
	 * fresh salt for a password) and rewrite every sealed record under it.
	 *
	 * Without this, "change my password" has no honest implementation for a
	 * locked cache - the app has to wipe and rebuild, which also throws away
	 * the durable destination's session, and a half-finished wipe leaves data
	 * no key can open. Requires the cache to be unlocked: what cannot be read
	 * cannot be re-sealed.
	 */
	reseal(secret: string | CryptoKey): Promise<void>;
	/** Drop the in-memory key: reads and writes lock until unlock() is called. */
	lockNow(): void;
	/** Whether no seal key is currently held. */
	readonly locked: boolean;
}

/** Narrow a cache to its lockable shape (created with { lock: true }). */
export function isLockableCache(cache: LocalCache): cache is LockableCache {
	return typeof (cache as Partial<LockableCache>).unlock === 'function';
}

/** In-memory LocalCache for tests and SSR paths where IndexedDB does not
 *  exist. Not encrypted - nothing is at rest. */
export function memoryCache(): LocalCache {
	const kvMap = new Map<string, unknown>();
	const sealedMap = new Map<string, unknown>();
	const journalMap = new Map<string, JournalBatch>();
	let collections: Record<string, unknown[]> | undefined;
	const files = new Map<string, CachedFile>();
	return {
		kv: mapKv(kvMap),
		// Nothing is at rest, so "sealed" is a separate space, not a cipher.
		sealedKv: mapKv(sealedMap),
		journal: {
			async append(key, batch) {
				journalMap.set(key, batch);
			},
			async read() {
				return [...journalMap].map(([key, batch]) => ({ key, batch: structuredClone(batch) }));
			},
			async drop(keys = [...journalMap.keys()]) {
				for (const key of keys) journalMap.delete(key);
			}
		},
		async load() {
			if (collections === undefined) return null;
			// Clone both ways: a returned reference must never alias internal state.
			return { collections: structuredClone(collections), files: [...files.values()] };
		},
		async saveCollections(c) {
			collections = structuredClone(c);
		},
		async saveFiles(fs) {
			files.clear();
			for (const f of fs) files.set(f.id, f);
		},
		async clear() {
			kvMap.clear();
			sealedMap.clear();
			journalMap.clear();
			collections = undefined;
			files.clear();
		}
	};
}

/** A KV over a Map: the in-memory cache's two spaces. */
function mapKv(map: Map<string, unknown>): KV {
	return {
		async get<T = unknown>(key: string): Promise<T | undefined> {
			return map.get(key) as T | undefined;
		},
		async set(key: string, value: unknown): Promise<void> {
			map.set(key, value);
		},
		async del(key: string): Promise<void> {
			map.delete(key);
		}
	};
}

/** A file record decoded for the caller: metadata plus the live blob. */
interface StoredFile {
	name: string;
	mime: string;
	blob: Blob;
}
/** A file record as stored: metadata in the clear, bytes sealed. */
/** A cached attachment. `meta` seals its name and type under the same key as
 *  its bytes: a name can say as much as the document. A record written before
 *  it carries `name` and `mime` in the clear, and still reads. */
type EncFile = ({ meta: EncEnvelope } | { name: string; mime: string }) & EncEnvelope;
type FileMeta = { name: string; mime: string };

const COLLECTIONS_KEY = '__collections';
const DEVICE_KEY = '__deviceKey';
const CACHE_KDF = '__cacheKdf';
/** The sealed kv space lives in the same object store, under its own prefix. */
const SEALED_PREFIX = 's:';
/** So does the journal: a new object store would raise the database version,
 *  and a version of the library that does not know it could no longer open it. */
const JOURNAL_PREFIX = 'j:';

/** The default browser cache. `name` scopes the database to one app, so two
 *  apps on the same origin never collide. */
async function sealFile(k: CryptoKey, meta: FileMeta, bytes: Uint8Array): Promise<EncFile> {
	const sealedMeta = await seal(k, new TextEncoder().encode(JSON.stringify(meta)));
	return { meta: sealedMeta, ...(await seal(k, bytes)) };
}

async function openFileMeta(k: CryptoKey, v: EncFile): Promise<FileMeta> {
	if (!('meta' in v)) return { name: v.name, mime: v.mime };
	if (!isEnvelope(v.meta)) {
		throw new SelfstoreError('BAD_FORMAT', 'Unrecognized cache record (not a sealed envelope).');
	}
	const meta = JSON.parse(new TextDecoder().decode(await unseal(k, v.meta))) as Partial<FileMeta>;
	if (typeof meta.name !== 'string' || typeof meta.mime !== 'string') {
		throw new SelfstoreError(
			'BAD_FORMAT',
			'Unrecognized cache record (file name or type missing).'
		);
	}
	return { name: meta.name, mime: meta.mime };
}

export function indexedDbCache(name: string, opts: { lock: true }): LockableCache;
export function indexedDbCache(name: string, opts?: { lock?: boolean }): LocalCache;
export function indexedDbCache(name: string, opts?: { lock?: boolean }): LocalCache {
	let _db: Promise<IDBPDatabase> | null = null;
	const db = (): Promise<IDBPDatabase> =>
		(_db ??= openDB(name, 1, {
			upgrade(d) {
				d.createObjectStore('kv');
				d.createObjectStore('files');
			},
			terminated() {
				_db = null;
			}
		}));

	/** Run `op` on the connection, reopening it once when the browser dropped it.
	 *  WebKit (every iOS browser) loses the connection while the page sits in the
	 *  background and never says so: each later transaction throws "Connection to
	 *  Indexed Database server lost. Refresh the page" until a reload. Kept, the
	 *  dead connection turned every save into a failure for the whole session. */
	async function withDb<T>(op: (d: IDBPDatabase) => Promise<T>): Promise<T> {
		const current = db();
		try {
			return await op(await current);
		} catch (e) {
			if (!isLostConnection(e)) throw e;
			if (_db === current) _db = null;
			void current.then((d) => d.close()).catch(() => undefined);
			return op(await db());
		}
	}

	// Lock mode: the seal key is supplied per session (unlock) and kept in RAM
	// only; no device key is ever written, so a copy of the profile carries no
	// usable key. Locked reads/writes reject with PASSWORD_REQUIRED.
	const lockMode = opts?.lock === true;
	let sealKey: CryptoKey | null = null;

	// The device key lives in this same database, so it and the data it protects
	// are cleared together (clear() wipes both) - no orphaned ciphertext.
	let _key: Promise<CryptoKey> | null = null;
	function key(): Promise<CryptoKey> {
		if (lockMode) {
			return sealKey
				? Promise.resolve(sealKey)
				: Promise.reject(
						new SelfstoreError(
							'PASSWORD_REQUIRED',
							'The local cache is locked - unlock() it first.'
						)
					);
		}
		// A failed read must not stick: cached, the rejection refused every later
		// seal of the session.
		_key ??= loadOrCreateKey().catch((e: unknown) => {
			_key = null;
			throw e;
		});
		return _key;
	}
	async function loadOrCreateKey(): Promise<CryptoKey> {
		return withDb(async (d) => {
			const existing = (await d.get('kv', DEVICE_KEY)) as CryptoKey | undefined;
			if (existing) return existing;
			// Generate outside the write tx (a non-IDB await would auto-close it), then
			// store only if still absent so a racing tab cannot clobber the key.
			const fresh = await newDeviceKey();
			const tx = d.transaction('kv', 'readwrite');
			if (!(await tx.store.get(DEVICE_KEY))) await tx.store.put(fresh, DEVICE_KEY);
			await tx.done;
			return (await d.get('kv', DEVICE_KEY)) as CryptoKey;
		});
	}

	async function decodeFile(v: EncFile): Promise<StoredFile> {
		if (!isEnvelope(v)) {
			throw new SelfstoreError('BAD_FORMAT', 'Unrecognized cache record (not a sealed envelope).');
		}
		const k = await key();
		const { name, mime } = await openFileMeta(k, v);
		const bytes = await unseal(k, v);
		return { name, mime, blob: new Blob([bytes as BlobPart], { type: mime }) };
	}

	const kv: KV = {
		async get<T = unknown>(key: string): Promise<T | undefined> {
			return (await withDb((d) => d.get('kv', `m:${key}`))) as T | undefined;
		},
		async set(key: string, value: unknown): Promise<void> {
			await withDb((d) => d.put('kv', value, `m:${key}`));
		},
		async del(key: string): Promise<void> {
			await withDb((d) => d.delete('kv', `m:${key}`));
		}
	};

	// The sealed space: JSON under the payload key, so a secret kept here (a
	// share key K, a mailbox id) is ciphertext in a dump exactly like the
	// collections - and, in lock mode, unreadable until the session unlocks.
	const sealedKv: KV = {
		async get<T = unknown>(k: string): Promise<T | undefined> {
			const raw = await withDb((d) => d.get('kv', `${SEALED_PREFIX}${k}`));
			if (raw === undefined) return undefined;
			if (!isEnvelope(raw)) {
				throw new SelfstoreError(
					'BAD_FORMAT',
					'Unrecognized cache record (not a sealed envelope).'
				);
			}
			return JSON.parse(new TextDecoder().decode(await unseal(await key(), raw))) as T;
		},
		async set(k: string, value: unknown): Promise<void> {
			const env = await seal(await key(), new TextEncoder().encode(JSON.stringify(value)));
			await withDb((d) => d.put('kv', env, `${SEALED_PREFIX}${k}`));
		},
		async del(k: string): Promise<void> {
			await withDb((d) => d.delete('kv', `${SEALED_PREFIX}${k}`));
		}
	};

	const journalKeys = async (d: IDBPDatabase): Promise<string[]> =>
		(await d.getAllKeys('kv', IDBKeyRange.bound(JOURNAL_PREFIX, `${JOURNAL_PREFIX}\uffff`))).map(
			String
		);

	const journal: CacheJournal = {
		async append(k, batch) {
			const env = await seal(await key(), encodeBatch(batch));
			await withDb((d) => d.put('kv', env, `${JOURNAL_PREFIX}${k}`));
		},
		async read() {
			return withDb(async (d) => {
				const out: { key: string; batch: JournalBatch | null }[] = [];
				for (const k of await journalKeys(d)) {
					const raw: unknown = await d.get('kv', k);
					// A damaged record costs its own edits, never the start.
					const batch = isEnvelope(raw)
						? await unseal(await key(), raw)
								.then(decodeBatch)
								.catch(() => null)
						: null;
					out.push({ key: k.slice(JOURNAL_PREFIX.length), batch });
				}
				return out;
			});
		},
		async drop(keys) {
			await withDb(async (d) => {
				const doomed = keys ? keys.map((k) => `${JOURNAL_PREFIX}${k}`) : await journalKeys(d);
				const tx = d.transaction('kv', 'readwrite');
				for (const k of doomed) void tx.store.delete(k);
				await tx.done;
			});
		}
	};

	// What this session last loaded or wrote under each id: the Blob, and the
	// name and type sealed beside it. The store keeps one Blob per body, so the
	// same bytes renamed or retyped arrive as the same Blob: compared on the Blob
	// alone, the new name reached the remote copy while an offline restart
	// reloaded the old one.
	const written = new Map<string, Pick<CachedFile, 'blob' | 'name' | 'mime'>>();
	const remember = (f: CachedFile): void => {
		written.set(f.id, { blob: f.blob, name: f.name, mime: f.mime });
	};
	const changed = (f: CachedFile, have: Set<string>): boolean => {
		if (!have.has(f.id)) return true;
		const last = written.get(f.id);
		return (
			last !== undefined && (last.blob !== f.blob || last.name !== f.name || last.mime !== f.mime)
		);
	};

	const base: LocalCache = {
		kv,
		sealedKv,
		journal,

		async load() {
			return withDb(async (d) => {
				const rawCollections = await d.get('kv', COLLECTIONS_KEY);
				if (rawCollections === undefined) return null;
				// A decrypt (or shape) failure throws, never returns null: init then
				// leaves the store not-ready, so auto-save cannot overwrite the bytes.
				if (!isEnvelope(rawCollections)) {
					throw new SelfstoreError(
						'BAD_FORMAT',
						'Unrecognized cache record (not a sealed envelope).'
					);
				}
				const collections = JSON.parse(
					new TextDecoder().decode(await unseal(await key(), rawCollections))
				) as Record<string, unknown[]>;
				const files: CachedFile[] = [];
				for (const fileKey of await d.getAllKeys('files')) {
					const v = (await d.get('files', fileKey)) as EncFile | undefined;
					if (!v) continue;
					const file = { id: String(fileKey), ...(await decodeFile(v)) };
					remember(file);
					files.push(file);
				}
				return { collections, files };
			});
		},

		async saveCollections(collections) {
			const bytes = new TextEncoder().encode(JSON.stringify(collections));
			const env = await seal(await key(), bytes);
			await withDb((d) => d.put('kv', env, COLLECTIONS_KEY));
		},

		async saveFiles(files) {
			return withDb(async (d) => {
				const have = new Set((await d.getAllKeys('files')).map(String));
				const want = new Set(files.map((f) => f.id));
				// Seal new blobs before opening the write tx: crypto is a non-IDB await and
				// would otherwise auto-close the transaction.
				const k = await key();
				const fresh = await Promise.all(
					files
						.filter((f) => changed(f, have))
						.map(async (f) => {
							const bytes = new Uint8Array(await f.blob.arrayBuffer());
							return { id: f.id, rec: await sealFile(k, { name: f.name, mime: f.mime }, bytes) };
						})
				);
				const tx = d.transaction('files', 'readwrite');
				for (const { id, rec } of fresh) tx.store.put(rec, id);
				for (const id of have) if (!want.has(id)) tx.store.delete(id);
				await tx.done;
				written.clear();
				for (const f of files) remember(f);
			});
		},

		async clear() {
			return withDb(async (d) => {
				await d.clear('kv');
				await d.clear('files');
				written.clear();
				_key = null; // next save mints a fresh device key
				sealKey = null; // lock mode: forget the session key (its kdf lived in kv, now gone)
			});
		},

		async requestPersistent() {
			if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
			try {
				if (await navigator.storage.persisted()) return true;
				return await navigator.storage.persist();
			} catch {
				return false;
			}
		}
	};

	if (!lockMode) return base;

	const lockable: LockableCache = {
		...base,
		get locked() {
			return sealKey === null;
		},
		lockNow() {
			sealKey = null;
		},
		async reseal(secret: string | CryptoKey): Promise<void> {
			const { keyFromPassword, freshCacheKdf } = await import('./cache-lock');
			const previous = sealKey;
			if (previous === null) {
				throw new SelfstoreError(
					'PASSWORD_REQUIRED',
					'reseal(): the local cache is locked - unlock() it first.'
				);
			}
			return withDb(async (d) => {
				// A password gets a fresh salt: reusing the old one would let a stolen
				// derivation survive the change the user just made.
				const kdf = typeof secret === 'string' ? freshCacheKdf() : null;
				const next = kdf ? await keyFromPassword(secret as string, kdf) : (secret as CryptoKey);

				// Re-encrypt everything BEFORE touching the database. Writing the new
				// salt first and the payload after would, on a crash or a closed tab in
				// between, leave records that no key opens - the cache would be lost
				// with the very gesture meant to keep it.
				const rawCollections = await d.get('kv', COLLECTIONS_KEY);
				const collections = isEnvelope(rawCollections)
					? await seal(next, await unseal(previous, rawCollections))
					: null;
				const files = await resealFiles(d, previous, next);
				// The sealed kv space and the journal follow the same key: a share key
				// left under the old secret would survive the change just made.
				const sealedRecords = await resealSealedKv(d, previous, next);

				// One transaction, so the salt and every record it governs land together.
				const tx = d.transaction(['kv', 'files'], 'readwrite');
				const store = tx.objectStore('kv');
				if (kdf) store.put(kdf, CACHE_KDF);
				else store.delete(CACHE_KDF); // an app-supplied key needs no salt
				if (collections) store.put(collections, COLLECTIONS_KEY);
				for (const { id, rec } of sealedRecords) store.put(rec, id);
				const fileStore = tx.objectStore('files');
				for (const { id, rec } of files) fileStore.put(rec, id);
				await tx.done;
				sealKey = next;
			});
		},
		async unlock(secret: string | CryptoKey): Promise<boolean> {
			// cache-lock (and its Argon2id dependency) load only when lock mode is
			// actually used, so the default cache path stays free of the KDF.
			const { keyFromPassword, freshCacheKdf, opens } = await import('./cache-lock');
			return withDb(async (d) => {
				let candidate: CryptoKey;
				if (typeof secret === 'string') {
					let kdf = (await d.get('kv', CACHE_KDF)) as CacheKdf | undefined;
					if (!kdf) {
						// Mint the salt once, race-safe against a second tab (same guard as
						// the device key): store only if still absent.
						const fresh = freshCacheKdf();
						const tx = d.transaction('kv', 'readwrite');
						if (!(await tx.store.get(CACHE_KDF))) await tx.store.put(fresh, CACHE_KDF);
						await tx.done;
						kdf = (await d.get('kv', CACHE_KDF)) as CacheKdf;
					}
					candidate = await keyFromPassword(secret, kdf);
				} else {
					candidate = secret;
				}
				// Trust the secret only once it opens existing data; an empty cache
				// accepts the first secret, which sets the lock.
				const raw = await d.get('kv', COLLECTIONS_KEY);
				if (isEnvelope(raw) && !(await opens(candidate, raw))) return false;
				sealKey = candidate;
				return true;
			});
		}
	};
	return lockable;
}

/** The browser dropped the connection under us (WebKit: UnknownError "server
 *  lost"; a forcibly closed connection: InvalidStateError). Reopening fixes it. */
function isLostConnection(e: unknown): boolean {
	const name = (e as { name?: unknown } | null)?.name;
	return name === 'UnknownError' || name === 'InvalidStateError';
}

async function resealFiles(
	d: IDBPDatabase,
	previous: CryptoKey,
	next: CryptoKey
): Promise<{ id: IDBValidKey; rec: EncFile }[]> {
	const files: { id: IDBValidKey; rec: EncFile }[] = [];
	for (const fileKey of await d.getAllKeys('files')) {
		const v = (await d.get('files', fileKey)) as EncFile | undefined;
		if (!v) continue;
		const meta = await openFileMeta(previous, v);
		files.push({ id: fileKey, rec: await sealFile(next, meta, await unseal(previous, v)) });
	}
	return files;
}

async function resealSealedKv(
	d: IDBPDatabase,
	previous: CryptoKey,
	next: CryptoKey
): Promise<{ id: IDBValidKey; rec: EncEnvelope }[]> {
	const records: { id: IDBValidKey; rec: EncEnvelope }[] = [];
	for (const kvKey of await d.getAllKeys('kv')) {
		if (typeof kvKey !== 'string' || !/^[sj]:/.test(kvKey)) continue;
		const v = await d.get('kv', kvKey);
		if (!isEnvelope(v)) continue;
		records.push({ id: kvKey, rec: await seal(next, await unseal(previous, v)) });
	}
	return records;
}
