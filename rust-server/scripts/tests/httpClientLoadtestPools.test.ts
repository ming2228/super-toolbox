import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import {materializeVars, commitScopedWrites, seedLoadtestPools} from "../core/utils/httpClientLoadtestPools.js";
import * as s from "../core/utils/httpClientStore.js";

useMemoryStore();

describe("httpClientLoadtestPools", () => {
	it("materialize prefers temp over collection over env", () => {
		const pools = {
			env: {a: "e", b: "e", c: "e"},
			collections: new Map([["col1", {b: "c", c: "c"}]])
		};
		assert.deepEqual(materializeVars(pools, "col1", {c: "t"}), {a: "e", b: "c", c: "t"});
		assert.deepEqual(materializeVars(pools, null, {c: "t"}), {a: "e", b: "e", c: "t"});
	});

	it("commit writes new env and collection keys into pools, not only existing names", () => {
		const pools = {env: {old: "1"}, collections: new Map([["col1", {keep: "k"}]])};
		const temp: Record<string, string> = {};
		const vars = {old: "1", keep: "k", freshEnv: "e2", freshCol: "c2", local: "t"};
		commitScopedWrites({
			pools,
			collectionId: "col1",
			temp,
			before: {old: "1", keep: "k"},
			runtime: {
				vars,
				tempKeys: new Set(["local"]),
				envKeys: new Set(["old", "freshEnv"]),
				collectionKeys: new Set(["keep", "freshCol"])
			}
		});
		assert.equal(pools.env.freshEnv, "e2");
		assert.equal(pools.collections.get("col1")!.freshCol, "c2");
		assert.equal(temp.local, "t");
		assert.equal(pools.env.old, "1");
	});

	it("commit accepts engine write-intent keys for new env and collection names", () => {
		const pools = {env: {existingEnv: "e1"}, collections: new Map([["col1", {existingCol: "c1"}]])};
		const envWrites = {newEnv: "e2"};
		const collectionWrites = {newCol: "c2"};
		commitScopedWrites({
			pools,
			collectionId: "col1",
			temp: {},
			before: {existingEnv: "e1", existingCol: "c1"},
			runtime: {
				vars: {
					existingEnv: "e1",
					existingCol: "c1",
					...envWrites,
					...collectionWrites
				},
				tempKeys: new Set(),
				envKeys: new Set(Object.keys(envWrites)),
				collectionKeys: new Set(Object.keys(collectionWrites))
			}
		});
		assert.equal(pools.env.newEnv, "e2");
		assert.equal(pools.collections.get("col1")!.newCol, "c2");
		assert.equal(Object.prototype.hasOwnProperty.call(pools.env, "newCol"), false);
	});

	it("commit treats script var changes that are not temp/collection as env pool writes", () => {
		const pools = {env: {token: "a"}, collections: new Map<string, Record<string, string>>()};
		const temp: Record<string, string> = {};
		commitScopedWrites({
			pools,
			collectionId: null,
			temp,
			before: {token: "a"},
			runtime: {
				vars: {token: "b"},
				tempKeys: new Set(),
				envKeys: new Set(),
				collectionKeys: new Set()
			}
		});
		assert.equal(pools.env.token, "b");
	});

	it("commit does not duplicate writes when a key is in both envKeys and collectionKeys", () => {
		const pools = {
			env: {token: "e"},
			collections: new Map([["col1", {token: "c"}]])
		};
		const temp: Record<string, string> = {};
		const runtime = {
			vars: {token: "c"} as Record<string, string>,
			tempKeys: new Set<string>(),
			envKeys: new Set(["token"]),
			collectionKeys: new Set(["token"])
		};
		commitScopedWrites({
			pools,
			collectionId: "col1",
			temp,
			before: {token: "c"},
			runtime
		});
		assert.equal(pools.env.token, "e");
		assert.equal(pools.collections.get("col1")!.token, "c");

		runtime.vars.token = "from-col";
		commitScopedWrites({
			pools,
			collectionId: "col1",
			temp,
			before: {token: "c"},
			runtime
		});
		assert.equal(pools.collections.get("col1")!.token, "from-col");
		assert.equal(pools.env.token, "e");
	});
});

describe("seedLoadtestPools", () => {
	it("seeds decrypted env and collection maps without merging env keys into the collection map", () => {
		const env = s.createEnvironment("dev");
		s.putEnvVar({environmentId: env.id, key: "token", value: "from-env", isSecret: false});
		s.putEnvVar({environmentId: env.id, key: "envOnly", value: "env-val", isSecret: false});
		const col = s.createCollection("shop");
		s.putCollectionVar({collectionId: col.id, key: "token", value: "from-col", isSecret: false});
		const pools = seedLoadtestPools(env.id, [col.id]);
		assert.equal(pools.env.token, "from-env");
		assert.equal(pools.env.envOnly, "env-val");
		const colMap = pools.collections.get(col.id)!;
		assert.equal(colMap.token, "from-col");
		assert.equal(Object.prototype.hasOwnProperty.call(colMap, "envOnly"), false);
		assert.equal(Object.prototype.hasOwnProperty.call(colMap, "missing"), false);
	});
});
