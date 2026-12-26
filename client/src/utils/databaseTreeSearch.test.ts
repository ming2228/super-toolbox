import assert from "node:assert/strict";
import test from "node:test";
import type {DatabaseCatalog, MysqlProfile} from "../../../shared/databaseManager.ts";
import {databaseNameMatcher, DatabaseTreeCache} from "./databaseTreeSearch.ts";

test("database tree search ignores case and underscores without treating SQL wildcards as patterns", () => {
	for (const query of ["bzg_mini", "mini_s", "mini_sh", "minish", "minishop", "BzgMiniShop", "mini_SHop"]) {
		assert.equal(databaseNameMatcher(query)("bzg_mini_shop"), true, query);
	}
	assert.equal(databaseNameMatcher("mini_shop")("MiniShop"), true);
	assert.equal(databaseNameMatcher("mini%shop")("mini_shop"), false);
	assert.equal(databaseNameMatcher("_")("users"), false);
	assert.equal(databaseNameMatcher("_")("test_data"), true);
	assert.equal(databaseNameMatcher("minishop")("mini_other_shop"), false);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const profile = (id: string): MysqlProfile => ({id, name: id, host: "localhost", user: "user", port: 3306, updateAt: 1});
const success = <T>(result: T) => ({success: true as const, code: 200, message: "", result});
const catalog = (name: string): DatabaseCatalog => ({
	version: "8", databases: ["empty", "shop", "constructor"],
	tables: {shop: [{name, type: "table"}, {name: "shop_view", type: "view"}]}
});
const noLazyReads = {
	search: async () => success({databases: ["shop"], matches: []}),
	databases: async () => assert.fail("unexpected database request"),
	tables: async () => assert.fail("unexpected table request")
};

test("publish grouped matches before the catalog, then filter the complete tree without more requests", async () => {
	const calls: string[] = [];
	let release!: () => void;
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async (_, query) => {
			calls.push(query);
			return success({databases: ["empty", "shop"], matches: [
				{database: "shop", name: "shop_view", type: "view" as const},
				{database: "shop", name: "shop_items", type: "table" as const}
			]});
		},
		catalog: async () => {
			calls.push("catalog");
			await new Promise<void>(resolve => {release = resolve;});
			return success(catalog("all_items"));
		}
	});
	cache.sync([profile("a")]);
	const branch = () => cache.snapshot().get("a")!;
	let published = false;
	cache.subscribe(() => {
		if (branch()?.preview?.query === "shop") published = true;
	});
	cache.search("shop");
	cache.search("shop");
	await tick();
	assert.ok(published);
	assert.deepEqual(branch().preview?.tables.get("empty"), []);
	assert.deepEqual(branch().preview?.tables.get("shop"), [{name: "shop_view", type: "view"}, {name: "shop_items", type: "table"}]);
	assert.equal(branch().catalog, "loading");
	release();
	await tick();
	assert.equal(branch().preview, undefined);
	assert.deepEqual(branch().tables.get("shop")?.value, catalog("all_items").tables.shop);
	cache.search("items");
	await tick();
	assert.deepEqual(calls, ["shop", "catalog"]);
});

test("queued searches use the latest keyword and take priority over catalogs within three shared slots", async () => {
	const pending = new Map<string, () => void>();
	const wait = async (key: string) => {
		await new Promise<void>(resolve => pending.set(key, resolve));
		pending.delete(key);
	};
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async (id, query) => {
			await wait(id + ":" + query);
			return success({databases: [], matches: []});
		},
		catalog: async id => {
			await wait(id + ":catalog");
			return success(catalog(id));
		}
	});
	cache.sync(["a", "b", "c", "d", "e"].map(profile));
	cache.search("one");
	assert.deepEqual([...pending.keys()], ["a:one", "b:one", "c:one"]);
	cache.search("two");
	pending.get("b:one")!();
	await tick();
	assert.equal(cache.snapshot().get("b")?.preview, undefined);
	assert.deepEqual([...pending.keys()], ["a:one", "c:one", "b:two"]);
	pending.get("b:two")!();
	await tick();
	assert.equal(cache.snapshot().get("b")?.preview?.query, "two");
	assert.deepEqual([...pending.keys()], ["a:one", "c:one", "d:two"]);
	pending.get("d:two")!();
	await tick();
	assert.deepEqual([...pending.keys()], ["a:one", "c:one", "e:two"]);
	pending.get("e:two")!();
	await tick();
	assert.equal(pending.size, 3);
	assert.ok([...pending.keys()].some(key => key.endsWith(":catalog")));
	cache.dispose();
	for (const finish of pending.values()) finish();
	await tick();
	assert.equal(cache.snapshot().size, 0);
});

test("clearing the filter drops queued searches and changed profiles ignore late matches", async () => {
	const signals: AbortSignal[] = [];
	const catalogs: string[] = [];
	let release!: () => void;
	const wait = new Promise<void>(resolve => {release = resolve;});
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async (_, __, signal) => {
			signals.push(signal);
			await wait;
			return success({databases: ["old"], matches: []});
		},
		catalog: async id => {catalogs.push(id); return success(catalog(id));}
	});
	const profiles = ["a", "b", "c", "d"].map(profile);
	cache.sync(profiles);
	cache.search("old");
	cache.search("");
	cache.sync([{...profiles[0], updateAt: 2}, ...profiles.slice(1)]);
	assert.ok(signals[0].aborted);
	release();
	await tick();
	assert.equal(signals.length, 3);
	assert.ok(!cache.snapshot().has("a"));
	assert.ok(!catalogs.includes("a"));
});

test("returning to the first keyword keeps its preview when a later lookup finishes out of order", async () => {
	const pending = new Map<string, () => void>();
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async (id, query) => {
			await new Promise<void>(resolve => pending.set(id + query, resolve));
			return success({databases: [query], matches: []});
		},
		catalog: async () => ({success: false, message: "timeout", code: 400})
	});
	cache.sync(["a", "b", "c", "d"].map(profile));
	cache.search("one");
	pending.get("aone")!();
	await tick();
	cache.search("two");
	pending.get("bone")!();
	await tick();
	cache.search("one");
	pending.get("atwo")!();
	await tick();
	assert.equal(cache.snapshot().get("a")?.preview?.query, "one");
	cache.dispose();
	for (const finish of pending.values()) finish();
	await tick();
});

test("a lazy refresh after catalog failure can remove the last table from a preview", async () => {
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async () => success({databases: ["shop"], matches: [{database: "shop", name: "old", type: "table" as const}]}),
		catalog: async () => ({success: false, message: "timeout", code: 400}),
		tables: async () => success([])
	});
	cache.sync([profile("a")]);
	cache.search("old");
	await tick();
	const branch = () => cache.snapshot().get("a")!;
	assert.equal(branch().catalog, "failed");
	assert.equal(branch().preview?.tables.get("shop")?.[0].name, "old");
	await cache.load("a", "shop", true);
	assert.deepEqual(branch().tables.get("shop")?.value, []);
	assert.deepEqual(branch().preview?.tables.get("shop"), []);
});

test("locating a queued connection can load its branch as soon as the search is cleared", async () => {
	let release!: () => void;
	const wait = new Promise<void>(resolve => {release = resolve;});
	const cache = new DatabaseTreeCache({
		search: async () => {await wait; return success({databases: [], matches: []});},
		catalog: async () => success(catalog("full")),
		databases: async () => success({databases: ["shop"], version: "8"}),
		tables: async () => success([{name: "located", type: "table" as const}])
	});
	cache.sync(["a", "b", "c", "d"].map(profile));
	cache.search("old");
	assert.equal(cache.snapshot().get("a")?.catalog, "searching");
	assert.equal(cache.snapshot().has("d"), false);
	cache.search("");
	await Promise.all([cache.load("d"), cache.load("d", "shop")]);
	assert.equal(cache.snapshot().get("d")?.tables.get("shop")?.value?.[0].name, "located");
	release();
	await tick();
	assert.equal(cache.snapshot().get("a")?.catalog, "ready");
	cache.dispose();
});

test("five manual expansions run alongside three slow catalogs without interrupting search", async () => {
	const pending = new Map<string, () => void>();
	const cancelled: string[] = [];
	const wait = (name: string, signal?: AbortSignal) => new Promise<void>(resolve => {
		const finish = () => {pending.delete(name); resolve();};
		signal?.addEventListener("abort", () => {cancelled.push(name); finish();}, {once: true});
		pending.set(name, finish);
	});
	const cache = new DatabaseTreeCache({
		search: noLazyReads.search,
		catalog: async (id, signal) => {await wait(id, signal); return success(catalog(id));},
		databases: async (id, signal) => {await wait(id + ":db", signal); return success({databases: ["shop"], version: "8"});},
		tables: async (id, db, signal) => {await wait(id + ":" + db, signal); return success([{name: "manual", type: "table" as const}]);}
	});
	const ids = ["a", "b", "c", "d", "e"];
	cache.sync(ids.map(profile));
	cache.search("shop");
	await tick();
	assert.deepEqual([...pending.keys()], ["a", "b", "c"]);
	cache.search("");
	const roots = ids.map(id => cache.load(id));
	assert.deepEqual([...pending.keys()], ["a", "b", "c", ...ids.map(id => id + ":db")]);
	assert.deepEqual(cancelled, []);
	assert.equal(cache.snapshot().get("b")?.preview?.query, "shop");
	for (const id of ids) pending.get(id + ":db")!();
	await Promise.all(roots);
	const tables = ids.map(id => cache.load(id, "shop"));
	assert.deepEqual([...pending.keys()], ["a", "b", "c", ...ids.map(id => id + ":shop")]);
	for (const id of ids) pending.get(id + ":shop")!();
	await Promise.all(tables);
	for (const id of ids) assert.equal(cache.snapshot().get(id)?.tables.get("shop")?.value?.[0].name, "manual");
	assert.deepEqual(cancelled, []);
	pending.get("b")!();
	await tick();
	assert.deepEqual([...pending.keys()], ["a", "c", "d"]);
	for (const finish of pending.values()) finish();
	await tick();
	assert.deepEqual([...pending.keys()], ["e"]);
	pending.get("e")!();
	await tick();
	assert.deepEqual([...cache.snapshot().values()].map(b => b.catalog), Array(5).fill("ready"));
	assert.deepEqual(cancelled, []);
});

test("manual reads start immediately, coalesce duplicate clicks and ignore removed profiles", async () => {
	const pending = new Map<string, () => void>();
	const calls: string[] = [];
	const signals: AbortSignal[] = [];
	const searches: string[] = [];
	const cache = new DatabaseTreeCache({
		databases: async (id, signal) => {
			calls.push(id);
			signals.push(signal!);
			await new Promise<void>(resolve => pending.set(id, resolve));
			return success({databases: [id], version: "8"});
		},
		search: async id => {
			searches.push(id);
			await new Promise<void>(resolve => pending.set(id + ":search", resolve));
			return success({databases: [], matches: []});
		},
		tables: noLazyReads.tables,
		catalog: async () => assert.fail("unexpected catalog")
	});
	const ids = ["a", "b", "c", "d", "e"];
	const profiles = ids.map(profile);
	cache.sync(profiles);
	const reads = ids.map(id => cache.load(id));
	const duplicate = cache.load("d");
	assert.deepEqual(calls, ids);
	assert.equal(cache.snapshot().get("e")?.root.pending, true);
	cache.search("mini");
	assert.deepEqual(searches, ["a", "b", "c"]);
	pending.get("b")!();
	await reads[1];
	assert.equal(cache.snapshot().get("d")?.root.pending, true);
	cache.search("");
	cache.sync(profiles.slice(1, 4));
	assert.ok(signals[0].aborted && signals[4].aborted);
	for (const id of ids) pending.get(id)!();
	await Promise.all([...reads, duplicate]);
	assert.equal(cache.snapshot().has("a"), false);
	assert.equal(cache.snapshot().has("e"), false);
	assert.deepEqual(cache.snapshot().get("d")?.root.value?.databases, ["d"]);
	cache.dispose();
	for (const finish of pending.values()) finish();
	await tick();
	assert.equal(cache.snapshot().size, 0);
});

test("expanding the same connection does not cancel or wait for its catalog", async () => {
	let release!: () => void;
	const cache = new DatabaseTreeCache({
		search: noLazyReads.search,
		catalog: async (_, signal) => {
			await new Promise<void>(resolve => {release = resolve;});
			assert.ok(!signal.aborted);
			return success(catalog("full"));
		},
		databases: async () => success({databases: ["shop"], version: "8"}),
		tables: async () => success([{name: "manual", type: "table" as const}])
	});
	cache.sync([profile("a")]);
	cache.refreshAll(true);
	await cache.load("a");
	await cache.load("a", "shop");
	const branch = () => cache.snapshot().get("a")!;
	assert.equal(branch().catalog, "loading");
	assert.deepEqual(branch().root.value?.databases, ["shop"]);
	assert.equal(branch().tables.get("shop")?.value?.[0].name, "manual");
	release();
	await tick();
	assert.equal(branch().tables.get("shop")?.value?.[0].name, "full");
});

test("a failed manual read clears the spinner and can be retried", async () => {
	let attempts = 0;
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		databases: async () => {
			if (!attempts++) throw new Error("offline");
			return success({databases: ["shop"], version: "8"});
		},
		catalog: async () => assert.fail("unexpected catalog")
	});
	cache.sync([profile("a")]);
	await cache.load("a");
	assert.deepEqual(cache.snapshot().get("a")?.root, {error: "offline"});
	await cache.load("a", undefined, true);
	assert.deepEqual(cache.snapshot().get("a")?.root.value?.databases, ["shop"]);
});

test("failed keyword search falls back to a complete catalog", async () => {
	let attempts = 0;
	const cache = new DatabaseTreeCache({...noLazyReads,
		search: async () => {attempts++; return {success: false, message: "timeout", code: 400};},
		catalog: async () => success(catalog("items"))
	});
	cache.sync([profile("a")]);
	cache.search("items");
	await tick();
	assert.equal(attempts, 1);
	assert.equal(cache.snapshot().get("a")?.tables.get("shop")?.value?.[0].name, "items");
});

test("one catalog supplies repeated filtering and lazy expansion, including empty schemas and views", async () => {
	const p = profile("local");
	let calls = 0;
	const cache = new DatabaseTreeCache({...noLazyReads, catalog: async () => success(catalog("shop_" + ++calls))});
	cache.sync([p]);
	cache.refreshAll(false);
	assert.equal(calls, 0);
	cache.search("shop");
	cache.search("shop");
	await tick();
	cache.sync([p]);
	cache.search("view");
	await cache.load(p.id);
	await cache.load(p.id, "shop");
	await cache.load(p.id, "empty");
	assert.equal(calls, 1);
	const branch = cache.snapshot().get(p.id)!;
	assert.deepEqual(branch.tables.get("constructor")?.value, []);
	assert.deepEqual(branch.tables.get("shop")?.value, catalog("shop_1").tables.shop);
	cache.refreshAll(false);
	await tick();
	assert.equal(calls, 2);
	assert.deepEqual(cache.snapshot().get(p.id)?.tables.get("shop")?.value, catalog("shop_2").tables.shop);
});

test("configuration changes and removal discard late results without disturbing other profiles", async () => {
	const a = profile("a"), b = profile("b");
	const calls: string[] = [];
	let release!: () => void;
	const wait = new Promise<void>(resolve => {release = resolve;});
	const signals: AbortSignal[] = [];
	const cache = new DatabaseTreeCache({...noLazyReads, catalog: async (id, signal) => {
		signals.push(signal);
		calls.push(id);
		if (calls.length === 1) {
			await wait;
			return success(catalog("old"));
		}
		return success(catalog("new"));
	}});
	cache.sync([a, b]);
	cache.search("shop");
	await tick();
	cache.sync([{...a, updateAt: 2}, b]);
	assert.ok(signals[0].aborted);
	assert.ok(!cache.snapshot().has(a.id));
	cache.search("new");
	release();
	await tick();
	assert.deepEqual(calls, ["a", "b", "a"]);
	assert.equal(cache.snapshot().get(a.id)?.tables.get("shop")?.value?.[0].name, "new");
	cache.sync([b]);
	assert.deepEqual([...cache.snapshot().keys()], ["b"]);
});

test("publish each finished catalog and refill its slot while two slower connections are still loading", async () => {
	const pending = new Map<string, () => void>();
	const cache = new DatabaseTreeCache({...noLazyReads, catalog: async id => {
		await new Promise<void>(resolve => pending.set(id, resolve));
		pending.delete(id);
		return success(catalog(id));
	}});
	const displayed = new Set<string>();
	const unsubscribe = cache.subscribe(() => {
		for (const [id, branch] of cache.snapshot()) {
			if (branch.catalog === "ready") displayed.add(id);
		}
	});
	cache.sync(["a", "b", "c", "d", "e"].map(profile));
	cache.refreshAll(true);
	assert.deepEqual([...pending.keys()], ["a", "b", "c"]);
	pending.get("b")!();
	await tick();
	assert.deepEqual([...displayed], ["b"]);
	assert.deepEqual([...pending.keys()], ["a", "c", "d"]);
	pending.get("d")!();
	await tick();
	assert.deepEqual([...displayed], ["b", "d"]);
	assert.deepEqual([...pending.keys()], ["a", "c", "e"]);
	for (const finish of pending.values()) finish();
	await tick();
	assert.equal(displayed.size, 5);
	unsubscribe();
	cache.dispose();
});

test("Enter retries only failed profiles, reuses previews and coalesces repeated presses", async () => {
	const searches: string[] = [];
	const catalogs: string[] = [];
	let offline = true;
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		search: async (id, query) => {
			searches.push(id + ":" + query);
			if (id === "offline" && offline) return {success: false, message: "offline", code: 400};
			return success({databases: ["shop"], matches: []});
		},
		catalog: async id => {
			catalogs.push(id);
			if (id !== "ready" && offline) return {success: false, message: "timeout", code: 400};
			return success(catalog("mini_shop"));
		}
	});
	cache.sync(["ready", "preview", "offline"].map(profile));
	cache.search("mini");
	await tick();
	assert.equal(cache.snapshot().get("ready")?.catalog, "ready");
	assert.equal(cache.snapshot().get("preview")?.catalog, "failed");
	assert.equal(cache.snapshot().get("offline")?.catalog, "failed");
	offline = false;
	cache.search("mini", {retryFailed: true});
	cache.search("mini", {retryFailed: true});
	await tick();
	assert.deepEqual(searches.slice(3), ["offline:mini"]);
	assert.deepEqual(catalogs.slice(3).sort(), ["offline", "preview"]);
	assert.ok([...cache.snapshot().values()].every(branch => branch.catalog === "ready"));
	cache.search("mini", {retryFailed: true});
	await tick();
	assert.equal(searches.length, 4);
	assert.equal(catalogs.length, 5);
	cache.dispose();
});

test("limit in-flight catalogs, isolate failures, retry explicitly, and stop on dispose", async () => {
	const profiles = Array.from({length: 9}, (_, i) => profile(String(i)));
	const signals: AbortSignal[] = [];
	const retries: string[] = [];
	const cache = new DatabaseTreeCache({...noLazyReads, databases: async id => {
		retries.push(id);
		return success({databases: ["shop"], version: "8"});
	}, catalog: async (id, signal) => {
		signals.push(signal);
		if (id === "1" && signals.length < 9) return {success: false, message: "offline", code: 400};
		return success(catalog("demo"));
	}});
	cache.sync(profiles);
	cache.refreshAll(true);
	cache.search("demo");
	assert.equal(signals.length, 3);
	await tick();
	assert.equal(signals.length, 9);
	assert.equal(cache.snapshot().get("1")?.catalog, "failed");
	assert.equal(cache.snapshot().get("8")?.catalog, "ready");
	cache.search("demo");
	assert.equal(signals.length, 9);
	await cache.load("1", undefined, true);
	assert.deepEqual(retries, ["1"]);
	await tick();
	assert.equal(cache.snapshot().get("1")?.catalog, "ready");
	cache.refreshAll(true);
	cache.dispose();
	await tick();
	assert.equal(signals.length, 13);
	assert.ok(signals.slice(-3).every(signal => signal.aborted));
	assert.equal(cache.snapshot().size, 0);
});

test("DDL refresh during a pending catalog coalesces and wins over its earlier snapshot", async () => {
	let calls = 0;
	const cache = new DatabaseTreeCache({
		...noLazyReads,
		tables: async () => success([{name: "after_ddl", type: "table" as const}]),
		catalog: async () => success(catalog("table_" + ++calls))
	});
	cache.sync([profile("a")]);
	cache.refreshAll(true);
	void cache.load("a", "shop", true);
	void cache.load("a", "shop", true);
	cache.search("shop");
	await tick();
	assert.equal(calls, 2);
	assert.equal(cache.snapshot().get("a")?.tables.get("shop")?.value?.[0].name, "table_2");
});

test("catalog failure keeps previous nodes and still allows lazy browsing", async () => {
	const cache = new DatabaseTreeCache({
		search: noLazyReads.search,
		databases: async () => success({databases: ["shop"], version: "8"}),
		tables: async () => success([{name: "one", type: "table" as const}]),
		catalog: async () => ({success: false, message: "timeout", code: 400})
	});
	cache.sync([profile("a"), profile("b")]);
	await cache.load("a");
	cache.search("one");
	await tick();
	await cache.load("b");
	for (const id of ["a", "b"]) {
		await cache.load(id, "shop");
		const branch = cache.snapshot().get(id)!;
		assert.deepEqual(branch.root.value?.databases, ["shop"]);
		assert.equal(branch.tables.get("shop")?.value?.[0].name, "one");
	}
});

test("parallel lazy reads work before search, refresh replaces tables, and the catalog wins over late reads", async () => {
	let name = "before";
	let delay: Promise<void> | undefined;
	const cache = new DatabaseTreeCache({
		search: noLazyReads.search,
		databases: async () => success({databases: ["shop"], version: "8"}),
		tables: async () => {await delay; return success([{name, type: "table" as const}]);},
		catalog: async () => success(catalog("catalog_result"))
	});
	cache.sync([profile("a")]);
	await Promise.all([cache.load("a"), cache.load("a", "shop")]);
	const branch = () => cache.snapshot().get("a")!;
	assert.deepEqual(branch().root.value?.databases, ["shop"]);
	assert.equal(branch().tables.get("shop")?.value?.[0].name, "before");
	let release!: () => void;
	delay = new Promise<void>(resolve => {release = resolve;});
	const late = cache.load("a", "shop", true);
	cache.search("catalog");
	await tick();
	release();
	await late;
	assert.equal(branch().tables.get("shop")?.value?.[0].name, "catalog_result");
	name = "after";
	await cache.load("a", "shop", true);
	cache.search("after");
	assert.deepEqual(branch().tables.get("shop")?.value, [{name, type: "table"}]);
});
