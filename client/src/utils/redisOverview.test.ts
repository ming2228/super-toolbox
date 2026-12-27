import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {buildDbSelectOptions, hitRateText, keysDbOptions, redisDbSelections} from "./redisOverview.ts";
import {initializeUserStorage} from "./userStorage.ts";

it("restores exact Keys selections across reloads, isolated by connection, service and account", () => {
	const entries = new Map<string,string>();
	Object.defineProperty(globalThis, "localStorage", {configurable:true, value:{
		getItem: (key:string) => entries.get(key) ?? null,
		setItem: (key:string,value:string) => entries.set(key,value),
		removeItem: (key:string) => entries.delete(key)
	}});
	initializeUserStorage("one", false, "a");
	const page = redisDbSelections();
	page.save("first", [0,1,2]);
	page.save("second", []);
	initializeUserStorage("two", false, "a");
	assert.deepEqual(redisDbSelections().read("first"), [0]);
	initializeUserStorage("one", false, "b");
	assert.deepEqual(redisDbSelections().read("first"), [0]);
	initializeUserStorage("one", false, "a");
	const restored = redisDbSelections();
	assert.deepEqual(restored.read("first"), [0,1,2]);
	assert.deepEqual(restored.read("second"), []);
	restored.remove("first");
	assert.deepEqual(redisDbSelections().read("first"), [0]);
	for (const key of entries.keys()) entries.set(key, "[-1,2,2,3.5,5]");
	assert.deepEqual(redisDbSelections().read("second"), [2,5]);
	for (const key of entries.keys()) entries.set(key, "invalid");
	assert.deepEqual(redisDbSelections().read("second"), [0]);
	Object.defineProperty(globalThis, "localStorage", {configurable:true, get() { throw Error("blocked"); }});
	const restricted = redisDbSelections();
	assert.deepEqual(restricted.read("first"), [0]);
	assert.equal(restricted.save("first", [1,2]), false);
	assert.deepEqual(restricted.read("first"), [1,2]);
	restricted.remove("first");
	assert.deepEqual(restricted.read("first"), [0]);
	Reflect.deleteProperty(globalThis, "localStorage");
});

it("keeps unchecked DBs available without INFO or CONFIG, and forgets removed DBs", t => {
	const entries = new Map<string,string>();
	Object.defineProperty(globalThis, "localStorage", {configurable:true, value:{
		getItem: (key:string) => entries.get(key) ?? null,
		setItem: (key:string,value:string) => entries.set(key,value),
		removeItem: (key:string) => entries.delete(key)
	}});
	t.after(() => { Reflect.deleteProperty(globalThis, "localStorage"); });
	initializeUserStorage("one", false, "a");
	const page = redisDbSelections();
	const denied = {error:"NOPERM INFO"};
	const noConfig = {overview:{databases:null, keyspace:[]}};
	const ids = (id: string, entry: Parameters<typeof keysDbOptions>[0]) => {
		const reloaded = redisDbSelections();
		return reloaded.options(id, entry, reloaded.read(id)).map(item => item.value);
	};
	page.save("first", [3]);
	page.remember("first", page.options("first", denied, page.read("first")));
	page.save("first", []);
	assert.deepEqual(redisDbSelections().read("first"), []);
	assert.deepEqual(ids("first", denied), [0,3]);
	assert.deepEqual(ids("first", noConfig), [0,3]);
	assert.deepEqual(ids("second", denied), [0]);
	initializeUserStorage("two", false, "a");
	assert.deepEqual(ids("first", denied), [0]);
	initializeUserStorage("one", false, "b");
	assert.deepEqual(ids("first", denied), [0]);
	initializeUserStorage("one", false, "a");
	page.remember("first", page.options("first", {overview:{databases:2,keyspace:[]}}, [3]));
	assert.deepEqual(ids("first", denied), [0,1]);
	page.remove("first");
	assert.deepEqual(ids("first", denied), [0]);
});

describe("buildDbSelectOptions", () => {
	it("allows DB0 after INFO failure even with an empty saved selection", () => {
		const entry = {error:"NOPERM INFO"};
		assert.deepEqual(keysDbOptions(undefined,[]),[]);
		assert.deepEqual(keysDbOptions(entry,[]),[{value:0,label:"0（—）"}]);
		assert.deepEqual(keysDbOptions(entry,[3,7]).map(o=>o.value),[0,3,7]);
	});
	it("retains selected empty DBs when CONFIG is unavailable and respects a known count", () => {
		const dbs = [1,3,5];
		assert.deepEqual(buildDbSelectOptions({databases:null,keyspace:[]}, dbs).map(o=>o.value), [0,1,3,5]);
		assert.deepEqual(buildDbSelectOptions({databases:2,keyspace:[]}, dbs).map(o=>o.value), [0,1]);
	});
	it("keeps configured or selected DBs with unknown counts when INFO is unavailable", () => {
		const partial = {keyspaceAvailable: false, keyspace: []};
		assert.deepEqual(buildDbSelectOptions({...partial, databases: 2}, 0).map(o => o.label), ["0（—）", "1（—）"]);
		assert.deepEqual(buildDbSelectOptions({...partial, databases: null}, 5).map(o => o.label), ["0（—）", "5（—）"]);
	});
	it("lists 0..databases-1 with keyspace counts", () => {
		const opts = buildDbSelectOptions(
			{databases: 4, keyspace: [{db: 0, keys: 1234, expires: 1}, {db: 2, keys: 5, expires: 0}]},
			0
		);
		assert.deepEqual(
			opts.map((o) => [o.value, o.label]),
			[
				[0, "0（1,234）"],
				[1, "1（0）"],
				[2, "2（5）"],
				[3, "3（0）"]
			]
		);
	});

	it("when databases is null uses keyspace ∪ selected ∪ 0", () => {
		const opts = buildDbSelectOptions(
			{databases: null, keyspace: [{db: 2, keys: 1, expires: 0}]},
			5
		);
		assert.deepEqual(opts.map((o) => o.value), [0, 2, 5]);
	});
});

describe("hitRateText", () => {
	it("returns em dash when denominator is 0 or data missing", () => {
		assert.equal(hitRateText(0, 0), "—");
		assert.equal(hitRateText(null, 0), "—");
		assert.equal(hitRateText(10, null), "—");
	});
	it("returns percent", () => {
		assert.equal(hitRateText(10, 0), "100%");
		assert.equal(hitRateText(1, 1), "50%");
	});
});
