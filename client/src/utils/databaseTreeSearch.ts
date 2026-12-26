import type {DatabaseCatalog, DatabaseTable, MysqlProfile} from "../../../shared/databaseManager.ts";
import type manager from "../http/databaseManager.ts";

export function databaseNameMatcher(query: string) {
	const term = query.trim().toLowerCase();
	const compact = term.replaceAll("_", "");
	return compact
		? (name: string) => name.toLowerCase().replaceAll("_", "").includes(compact)
		: (name: string) => name.includes(term);
}

type NodeState<T> = {pending?: boolean; error?: string; value?: T};
type Branch = {
	root: NodeState<Pick<DatabaseCatalog, "version" | "databases">>;
	tables: Map<string, NodeState<DatabaseTable[]>>;
	preview?: {query: string; tables: Map<string, DatabaseTable[]>};
	catalog?: "queued" | "searching" | "loading" | "ready" | "failed";
};
type Source = Pick<typeof manager, "databases" | "tables" | "search" | "catalog">;
type TreeRead = {
	key: string;
	id: string;
	db?: string;
	controller: AbortController;
	done: Promise<void>;
	finish: () => void;
};
const maxConcurrentSearches = 3;

// One instance per signed-in workspace. Lazy tree reads and search use the same
// snapshot, so a refresh replaces removed tables as well as adding new ones.
export class DatabaseTreeCache {
	private source: Source;
	private branches = new Map<string, Branch>();
	private profiles = new Map<string, MysqlProfile>();
	private currentQuery = "";
	private queries = new Map<string, string>();
	private catalogs = new Set<string>();
	private requests = new Map<string, {controller: AbortController; query?: string}>();
	private reads = new Map<string, TreeRead>();
	private listeners = new Set<() => void>();

	constructor(source: Source) {
		this.source = source;
	}

	subscribe = (notify: () => void) => {
		this.listeners.add(notify);
		return () => this.listeners.delete(notify);
	};
	snapshot = () => this.branches;

	private publish(id: string, branch?: Branch) {
		this.branches = new Map(this.branches);
		if (branch) this.branches.set(id, branch);
		else this.branches.delete(id);
		for (const notify of this.listeners) notify();
	}

	// The profile list retains object identity for unchanged connection settings.
	sync(profiles: MysqlProfile[]) {
		const next = new Map(profiles.map(profile => [profile.id, profile]));
		for (const [id, previous] of this.profiles) {
			if (next.get(id) !== previous) this.clearProfile(id);
		}
		this.profiles = next;
		this.drain();
	}

	forget(id: string) {
		this.clearProfile(id);
		this.drain();
	}

	private clearProfile(id: string) {
		this.cancelReads(id);
		this.profiles.delete(id);
		this.queries.delete(id);
		this.catalogs.delete(id);
		this.requests.get(id)?.controller.abort();
		this.requests.delete(id);
		if (this.branches.has(id)) this.publish(id);
	}

	dispose() {
		this.cancelReads();
		this.currentQuery = "";
		this.queries.clear();
		this.catalogs.clear();
		for (const {controller} of this.requests.values()) controller.abort();
		this.requests.clear();
		this.branches = new Map();
		this.profiles.clear();
	}

	// Replace queued keywords, but let any running catalog finish for all future filters.
	search(query: string, {retryFailed = false} = {}) {
		this.currentQuery = query;
		this.queries.clear();
		if (!query) return;
		for (const id of this.profiles.keys()) {
			const branch = this.branches.get(id);
			if (retryFailed && branch?.catalog === "failed") {
				this.catalogs.add(id);
				if (branch.preview?.query !== query) this.queries.set(id, query);
				continue;
			}
			if (branch?.catalog && branch.catalog !== "searching" && branch.catalog !== "queued") continue;
			if (branch?.preview?.query === query || this.requests.get(id)?.query === query) continue;
			this.queries.set(id, query);
		}
		this.drain();
	}

	refreshAll(searching: boolean) {
		for (const id of this.profiles.keys()) {
			if (searching || this.branches.has(id)) this.catalogs.add(id);
		}
		this.drain();
	}

	// Only keyword lookups and background catalogs share these slots.
	// Manual reads run independently and never preempt a search.
	private drain() {
		for (const [id, query] of this.queries) {
			if (this.requests.size >= maxConcurrentSearches) return;
			if (this.requests.has(id)) continue;
			this.queries.delete(id);
			this.catalogs.add(id);
			void this.run(id, query);
		}
		for (const id of this.catalogs) {
			if (this.requests.size >= maxConcurrentSearches) return;
			if (this.requests.has(id)) continue;
			this.catalogs.delete(id);
			void this.run(id);
		}
	}

	private async run(id: string, query?: string) {
		const controller = new AbortController();
		const {signal} = controller;
		this.requests.set(id, {controller, query});
		const current = (): Branch => this.branches.get(id) ?? {root: {}, tables: new Map()};
		try {
			if (query) {
				this.publish(id, {...current(), catalog: "searching"});
				const response = await this.source.search(id, query, signal);
				if (signal.aborted || !response.success || this.currentQuery !== query) return;
				// Keep partial results separate from lazy reads and the complete cache.
				const tables = new Map<string, DatabaseTable[]>();
				for (const database of response.result.databases) tables.set(database, []);
				for (const {database, name, type} of response.result.matches) {
					const group = tables.get(database);
					if (group) group.push({name, type});
					else tables.set(database, [{name, type}]);
				}
				this.publish(id, {...current(), preview: {query, tables}});
				return;
			}
			this.publish(id, {...current(), catalog: "loading"});
			const response = await this.source.catalog(id, signal);
			if (!response.success) throw new Error(response.message);
			// An explicit refresh can supersede this in-flight snapshot.
			if (signal.aborted || this.catalogs.has(id)) return;
			const {version, databases, tables} = response.result;
			const branch: Branch = {root: {value: {version, databases}}, tables: new Map(), catalog: "ready"};
			for (const db of databases) {
				branch.tables.set(db, {value: Object.hasOwn(tables, db) ? tables[db] : []});
			}
			this.cancelReads(id);
			this.publish(id, branch);
		} catch {
			// Preview failures fall back to the catalog. A failed catalog should
			// leave any useful preview and previously expanded nodes available.
			if (!signal.aborted && !query) {
				this.publish(id, {...current(), catalog: "failed"});
			}
		} finally {
			if (this.requests.get(id)?.controller === controller) {
				this.requests.delete(id);
				if (query) this.publish(id, {...current(), catalog: "queued"});
				this.drain();
			}
		}
	}

	private cancelReads(id?: string) {
		for (const read of this.reads.values()) {
			if (id === undefined || read.id === id) this.finishRead(read, true);
		}
	}

	private finishRead(read: TreeRead, cancel = false) {
		if (!this.reads.delete(read.key)) return;
		if (cancel) read.controller.abort();
		read.finish();
	}

	// Normal expansion only needs this node, even during a full catalog scan.
	// Repeated clicks share the same pending read. A DDL change, however, must
	// also invalidate a snapshot that may have started before the change.
	async load(id: string, db?: string, refresh = false) {
		const branch: Branch = this.branches.get(id) ?? {root: {}, tables: new Map()};
		const node = db ? branch.tables.get(db) : branch.root;
		if (!refresh && node?.value) return;
		const refreshCatalog = refresh && (this.requests.has(id) || this.queries.has(id) || (!db && !!branch.catalog));
		if (refreshCatalog) this.catalogs.add(id);
		const key = JSON.stringify([id, db]);
		const previous = this.reads.get(key);
		if (previous) {
			if (!refresh) return previous.done;
			this.finishRead(previous, true);
		}
		let finish!: () => void;
		const done = new Promise<void>(resolve => {finish = resolve;});
		const read: TreeRead = {key, id, db, controller: new AbortController(), done, finish};
		this.reads.set(key, read);
		void this.runRead(read);
		if (refreshCatalog) this.drain();
		return done;
	}

	private async runRead(read: TreeRead) {
		const {id, db, controller: {signal}} = read;
		const branch: Branch = this.branches.get(id) ?? {root: {}, tables: new Map()};
		if (db) {
			const node = {value: branch.tables.get(db)?.value, pending: true};
			this.publish(id, {...branch, tables: new Map(branch.tables).set(db, node)});
		} else {
			this.publish(id, {...branch, root: {value: branch.root.value, pending: true}});
		}
		try {
			if (db) {
				const response = await this.source.tables(id, db, signal);
				if (signal.aborted) return;
				if (!response.success) throw new Error(response.message);
				const current = this.branches.get(id)!;
				// Even an empty list supersedes old matches after a table refresh.
				const preview = current.preview?.tables.has(db)
					? {...current.preview, tables: new Map(current.preview.tables).set(db, [])}
					: current.preview;
				this.publish(id, {...current, preview, tables: new Map(current.tables).set(db, {value: response.result})});
			} else {
				const response = await this.source.databases(id, signal);
				if (signal.aborted) return;
				if (!response.success) throw new Error(response.message);
				this.publish(id, {...this.branches.get(id)!, root: {value: response.result}});
			}
		} catch (error) {
			if (signal.aborted) return;
			const current = this.branches.get(id)!;
			const failed = {error: error instanceof Error && error.message || "加载失败"};
			this.publish(id, db
				? {...current, tables: new Map(current.tables).set(db, failed)}
				: {...current, root: failed});
		} finally {
			if (!signal.aborted) this.finishRead(read);
		}
	}
}
