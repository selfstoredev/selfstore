// What a mirror leaves out. A share hands every member the whole copy, so what
// must stay on this side (a token, a private note) is dropped before the copy
// is built, together with the merge metadata that describes it.

import { idOf, type ReplicaState, type SyncConfig, type SyncMeta } from '../sync/merge';

/** Collections and record fields a mirror never publishes (see attachMirror). */
export interface MirrorExclusion {
	/** Collection names left out whole. */
	collections?: readonly string[];
	/** Top-level field names left out of every record, by collection. */
	fields?: Readonly<Record<string, readonly string[]>>;
}

type Collections = Record<string, unknown[]>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const without = <T>(o: Record<string, T>, keys: readonly string[]): Record<string, T> =>
	Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

/** The published form of one replica: rows, clocks and hashes of what is
 *  excluded are gone, so a reader sees neither the value nor a trace of it. */
export function withhold(state: ReplicaState, exclude: MirrorExclusion): ReplicaState {
	const dropped = exclude.collections ?? [];
	const collections = without(state.collections, dropped);
	const cols: SyncMeta['cols'] = without(state.meta.cols, dropped);
	for (const [name, keys] of Object.entries(exclude.fields ?? {})) {
		if (Object.hasOwn(collections, name)) {
			collections[name] = collections[name].map((r) => (isRecord(r) ? without(r, keys) : r));
		}
		if (!Object.hasOwn(cols, name)) continue;
		const { clocks, deleted, fields } = cols[name];
		// A record's hash covers the excluded value, and no reader needs it.
		cols[name] = { clocks, deleted, hashes: {} };
		if (fields) {
			cols[name].fields = Object.fromEntries(
				Object.entries(fields).map(([id, stamps]) => [id, without(stamps, keys)])
			);
		}
	}
	return { collections, meta: { ...state.meta, cols } };
}

/** A member edits the record they were given, without the excluded field: put
 *  this side's value back before the merge, or their edit would erase it. */
export function restoreWithheld(
	incoming: Collections,
	local: Collections,
	exclude: MirrorExclusion,
	sync: SyncConfig
): Collections {
	const out = { ...incoming };
	for (const [name, keys] of Object.entries(exclude.fields ?? {})) {
		if (!Object.hasOwn(out, name) || !Object.hasOwn(local, name)) continue;
		const mine = new Map(local[name].map((r) => [idOf(sync, name, r), r]));
		out[name] = out[name].map((row) => {
			const own = mine.get(idOf(sync, name, row));
			if (!isRecord(row) || !isRecord(own)) return row;
			const kept = keys.filter((k) => Object.hasOwn(own, k) && !Object.hasOwn(row, k));
			return { ...row, ...Object.fromEntries(kept.map((k) => [k, own[k]])) };
		});
	}
	return out;
}
