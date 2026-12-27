import {userStorage, userStorageKey} from "./userStorage.ts";

// Keys browsing is independent of the DB targeted by batch writes.
function dbListStorage(prefix: string) {
	const fallback = new Map<string, number[]>();
	const key = (id:string) => prefix + id;
	return {
		read(id:string):number[] {
			const pending = fallback.get(userStorageKey(key(id)));
			if (pending) return pending;
			try {
				const stored:unknown = JSON.parse(userStorage.getItem(key(id)) ?? "null");
				if (Array.isArray(stored)) {
					const ids = stored.filter(db => Number.isSafeInteger(db) && db >= 0);
					return [...new Set<number>(ids)].sort((a,b) => a-b);
				}
			} catch { /* Missing or inaccessible browser storage. */ }
			return [0];
		},
		save(id:string, values:number[]) {
			try {
				userStorage.setItem(key(id), JSON.stringify(values));
				fallback.delete(userStorageKey(key(id)));
				return true;
			} catch {
				fallback.set(userStorageKey(key(id)), values);
				return false;
			}
		},
		remove(id:string) {
			fallback.delete(userStorageKey(key(id)));
			try { userStorage.removeItem(key(id)); } catch { /* Storage unavailable. */ }
		}
	};
}

export function redisDbSelections() {
	const selected = dbListStorage("redis:keys:dbs:");
	const known = dbListStorage("redis:keys:known-dbs:");
	return {
		read: selected.read,
		save: selected.save,
		options(id: string, entry: Parameters<typeof keysDbOptions>[0], dbs: number[]) {
			return keysDbOptions(entry, [...dbs, ...known.read(id)]);
		},
		remember(id: string, options: {value: number}[]) {
			// A known server count replaces previous candidates, including after a shrink.
			if (options.length) known.save(id, options.map(option => option.value));
		},
		remove(id: string) {
			selected.remove(id);
			known.remove(id);
		}
	};
}

export type RedisOverviewKeyspace = {
	keyspaceAvailable?: boolean;
	databases: number | null;
	keyspace: {db: number; keys: number; expires: number}[];
};

export function buildDbSelectOptions(
	overview: RedisOverviewKeyspace,
	selectedDb: number | number[]
): {value: number; label: string}[] {
	const countByDb = new Map(overview.keyspace.map((r) => [r.db, r.keys]));
	let dbs: number[];
	if (overview.databases != null && overview.databases > 0) {
		dbs = Array.from({length: overview.databases}, (_, i) => i);
	} else {
		const selected = Array.isArray(selectedDb) ? selectedDb : [selectedDb];
		dbs = [...new Set([0, ...overview.keyspace.map((r) => r.db), ...selected])].sort((a, b) => a - b);
	}
	return dbs.map((db) => {
		const keys = countByDb.get(db) ?? (overview.keyspaceAvailable === false ? null : 0);
		return {value: db, label: `${db}（${keys?.toLocaleString("en-US") ?? "—"}）`};
	});
}

// INFO may be denied even when SELECT and SCAN are available.
export function keysDbOptions(entry: {overview?: RedisOverviewKeyspace; error?: string} | undefined, selected: number[]) {
	if (entry?.overview) return buildDbSelectOptions(entry.overview, selected);
	if (!entry?.error) return [];
	return buildDbSelectOptions({databases:null,keyspace:[],keyspaceAvailable:false}, selected);
}

export function hitRateText(hits: number | null, misses: number | null): string {
	if (hits == null || misses == null) return "—";
	const total = hits + misses;
	if (total === 0) return "—";
	return `${Math.round((100 * hits) / total)}%`;
}
