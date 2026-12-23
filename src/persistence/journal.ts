// The write-ahead journal: what changed since the last snapshot, written at
// once so an edit outlives a page that closes before the debounced save. One
// small record per batch, replayed over the snapshot at the next start and
// dropped as soon as a snapshot holds it. The snapshot stays the only format
// anything else reads.

import type { Snapshot, SnapshotFile } from '../selfstore/types';
import { SelfstoreError } from '../selfstore/errors';
import { parseJsonEntry } from '../selfstore/archive';
import { idOf, type ColMeta, type SyncConfig, type SyncMeta } from '../sync/merge';
import { hlcWall, type Hlc } from '../sync/hlc';

/** What one edit changed (see LocalStore.record). */
export interface StoreChange {
	collections?: Record<string, { put?: readonly unknown[]; remove?: readonly string[] }>;
	files?: { put?: readonly SnapshotFile[]; remove?: readonly string[] };
}

/** One edit as written: `clocks` holds the clock each touched record had, by
 *  collection, which is how a replay knows whether it moved since. */
export interface JournalEntry extends StoreChange {
	at: number;
	clocks: Record<string, Record<string, Hlc | null>>;
}

/** What one write to the journal holds. */
export interface JournalBatch {
	/** Schema version the records are shaped for. */
	schema: number;
	entries: JournalEntry[];
}

/** Where a cache keeps the journal. Optional on a LocalCache: without one, an
 *  edit is on the device only once the debounced save has run. */
export interface CacheJournal {
	append(key: string, batch: JournalBatch): Promise<void>;
	/** Every batch in key order; null for one that can no longer be read. */
	read(): Promise<{ key: string; batch: JournalBatch | null }[]>;
	/** Drop these batches, or all of them. */
	drop(keys?: readonly string[]): Promise<void>;
}

const own = <T>(table: Record<string, T> | undefined, key: string): T | undefined =>
	table && Object.hasOwn(table, key) ? table[key] : undefined;

function clockOf(col: ColMeta | undefined, id: string): Hlc | null {
	return own(col?.clocks, id) ?? own(col?.deleted, id) ?? null;
}

/** Date an edit and note the clock of every record it touches. The values are
 *  copied: the caller may change its own right after. */
export function journalEntry(change: StoreChange, meta: SyncMeta, sync: SyncConfig): JournalEntry {
	const copy = structuredClone(change);
	const clocks = Object.entries(copy.collections ?? {}).map(([name, { put = [], remove = [] }]) => {
		const ids = [...put.map((row) => idOf(sync, name, row)), ...remove];
		const col = own(meta.cols, name);
		return [
			name,
			Object.fromEntries(ids.filter((id) => id !== null).map((id) => [id, clockOf(col, id)]))
		];
	});
	return { ...copy, at: Date.now(), clocks: Object.fromEntries(clocks) };
}

/** Whether an edit is still news: its record has not moved since, or what moved
 *  it (another tab, another version of the library) is older. */
function isNews(entry: JournalEntry, name: string, id: string, meta: SyncMeta): boolean {
	const now = clockOf(own(meta.cols, name), id);
	return now === null || now === own(own(entry.clocks, name), id) || entry.at > hlcWall(now);
}

type Rows = Map<string | symbol, unknown>;

/** One edit over the rows of one collection, by id. */
function replayRows(
	table: Rows,
	name: string,
	entry: JournalEntry,
	meta: SyncMeta,
	sync: SyncConfig
): void {
	const { put = [], remove = [] } = entry.collections![name];
	for (const id of remove) if (isNews(entry, name, id, meta)) table.delete(id);
	for (const row of put) {
		const id = idOf(sync, name, row);
		if (id !== null && isNews(entry, name, id, meta)) table.set(id, row);
	}
}

/** Lay the journal over the snapshot it follows. `savedAt` dates that snapshot:
 *  files carry no clock, so an older removal is not trusted over it. */
export function replay(
	snap: Snapshot,
	meta: SyncMeta,
	entries: readonly JournalEntry[],
	sync: SyncConfig,
	savedAt: number
): Snapshot {
	const rows = new Map<string, Rows>();
	for (const [name, list] of Object.entries(snap.collections)) {
		rows.set(name, new Map(list.map((r) => [idOf(sync, name, r) ?? Symbol('no id'), r])));
	}
	const files = new Map(snap.files.map((f) => [f.id, f]));
	for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
		for (const name of Object.keys(entry.collections ?? {})) {
			if (!rows.has(name)) rows.set(name, new Map());
			replayRows(rows.get(name)!, name, entry, meta, sync);
		}
		const { put = [], remove = [] } = entry.files ?? {};
		if (entry.at >= savedAt) for (const id of remove) files.delete(id);
		for (const f of put) files.set(f.id, f);
	}
	return {
		collections: Object.fromEntries([...rows].map(([name, table]) => [name, [...table.values()]])),
		files: [...files.values()]
	};
}

const HEAD_BYTES = 4;

/** A batch as bytes: the length of a JSON head, the head, then the file bodies. */
export function encodeBatch(batch: JournalBatch): Uint8Array {
	const bodies: Uint8Array[] = [];
	const entries = batch.entries.map((e) => {
		if (!e.files?.put) return e;
		const put = e.files.put.map((f) => {
			bodies.push(f.bytes);
			return { ...f, bytes: f.bytes.length };
		});
		return { ...e, files: { ...e.files, put } };
	});
	const json = JSON.stringify({ ...batch, entries });
	const head = new TextEncoder().encode(json);
	const out = new Uint8Array(bodies.reduce((n, b) => n + b.length, HEAD_BYTES + head.length));
	new DataView(out.buffer).setUint32(0, head.length);
	out.set(head, HEAD_BYTES);
	let at = HEAD_BYTES + head.length;
	for (const body of bodies) {
		out.set(body, at);
		at += body.length;
	}
	return out;
}

export function decodeBatch(bytes: Uint8Array): JournalBatch {
	const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
	let at = HEAD_BYTES + length;
	const batch = parseJsonEntry(bytes.subarray(HEAD_BYTES, at), 'journal') as JournalBatch;
	if (!Array.isArray(batch?.entries)) {
		throw new SelfstoreError('BAD_FORMAT', 'Unrecognized journal record.');
	}
	for (const entry of batch.entries) {
		for (const f of entry.files?.put ?? []) {
			const size = f.bytes as unknown as number;
			f.bytes = bytes.slice(at, at + size);
			at += size;
		}
	}
	return batch;
}
