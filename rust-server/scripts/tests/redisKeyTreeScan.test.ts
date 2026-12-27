import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	aggregateKeysToTreePage,
	buildLayerPrefix,
	fillTreePage,
	filterKeysForFolderDelete,
	matchRedisGlob,
	resolveScanMatchPattern,
	TreePageBuilder
} from "../core/utils/redisKeyTreeScan.js";

describe("fillTreePage", () => {
	it("resumes the final batch and replays folder deduplication without losing leaves", async () => {
		const scan = async (cursor: string): Promise<[string, string[]]> => {
			assert.equal(cursor, "0");
			return ["0", ["a:1", "b", "a:2", "c", "d"]];
		};
		const first = new TreePageBuilder("", ":", 2, "*");
		const token = await fillTreePage(first, "0", scan);
		assert.equal(token, "0:2");
		assert.deepEqual(first.build().nodes, [{type:"leaf",key:"b"},{type:"folder",name:"a"}]);
		const last = new TreePageBuilder("", ":", 2, "*");
		assert.equal(await fillTreePage(last, token, scan), "0");
		assert.deepEqual(last.build().nodes, [{type:"leaf",key:"c"},{type:"leaf",key:"d"}]);
	});

	it("retains a nonzero cursor when the scan budget is exhausted", async () => {
		const builder = new TreePageBuilder("", ":", 2, "*");
		assert.equal(await fillTreePage(builder, "0", async cursor => [String(Number(cursor)+1), []]), "500");
	});
});

describe("buildLayerPrefix", () => {
	it("root is empty", () => {
		assert.equal(buildLayerPrefix([], ":"), "");
	});
	it("nested path", () => {
		assert.equal(buildLayerPrefix(["user", "1001"], ":"), "user:1001:");
	});
});

describe("filterKeysForFolderDelete", () => {
	it("keeps keys under folder prefix and matching filter", () => {
		const keys = ["user:profile:name", "user:profile", "user:other:name", "other:key"];
		assert.deepEqual(
			filterKeysForFolderDelete(keys, "user:profile:", "*"),
			["user:profile:name"]
		);
	});

	it("respects active filter pattern", () => {
		const keys = ["user:session:1", "user:session:history", "user:cache:1"];
		assert.deepEqual(
			filterKeysForFolderDelete(keys, "user:session:", "*session*"),
			["user:session:1", "user:session:history"]
		);
	});
});

describe("matchRedisGlob", () => {
	it("matches UTF-8 bytes, escaped metacharacters, ranges and line breaks", () => {
		assert.equal(matchRedisGlob("a:中", "a:?"), false);
		assert.equal(matchRedisGlob("a:中", "a:???"), true);
		assert.equal(matchRedisGlob("a:😀", "a:????"), true);
		assert.equal(matchRedisGlob("a:中", "a:[中]"), false);
		assert.equal(matchRedisGlob("a:hello\nx", "a:*x"), true);
		assert.equal(matchRedisGlob("a:*", "a:\\*"), true);
		assert.equal(matchRedisGlob("a:\\unwanted", "a:\\*"), false);
		assert.equal(matchRedisGlob("a:x", "a:[z-a]"), true);
		assert.equal(matchRedisGlob("a:x", "a:[^a-z]"), false);
		assert.equal(matchRedisGlob("a:]", "a:[\\]]"), true);
	});
	it("matches star pattern", () => {
		assert.equal(matchRedisGlob("user:1", "*"), true);
		assert.equal(matchRedisGlob("session", "*"), true);
	});
	it("matches contains-style pattern", () => {
		assert.equal(matchRedisGlob("my-session-key", "*session*"), true);
		assert.equal(matchRedisGlob("other", "*session*"), false);
	});
});

describe("resolveScanMatchPattern", () => {
	it("empty filter at root uses star", () => {
		assert.equal(resolveScanMatchPattern("", [], ":"), "*");
	});
	it("empty filter under prefix uses prefix star", () => {
		assert.equal(resolveScanMatchPattern("", ["user"], ":"), "user:*");
	});
	it("non-empty filter at root uses normalized pattern", () => {
		assert.equal(resolveScanMatchPattern("session", [], ":"), "*session*");
	});
	it("non-empty filter under prefix still uses scoped scan", () => {
		assert.equal(
			resolveScanMatchPattern("history_geo", ["shop_geo_cache"], ":"),
			"shop_geo_cache:*"
		);
	});
});

describe("aggregateKeysToTreePage", () => {
	it("collapses many keys under one folder into one slot", () => {
		const keys = Array.from({length: 30}, (_, i) => `user:${i}`);
		const page = aggregateKeysToTreePage(keys, {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.equal(page.nodes.length, 1);
		assert.equal(page.nodes[0].type, "folder");
		if (page.nodes[0].type === "folder") assert.equal(page.nodes[0].name, "user");
	});

	it("stops at pageSize display slots", () => {
		const keys: string[] = [];
		for (let i = 0; i < 150; i++) keys.push(`k${i}`);
		const page = aggregateKeysToTreePage(keys, {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.equal(page.nodes.length, 100);
		assert.equal(page.hasMore, true);
		assert.equal(page.consumedKeyCount, 100);
	});

	it("folder and leaf same name at root", () => {
		const page = aggregateKeysToTreePage(["user", "user:1"], {
			prefix: "",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		const types = page.nodes.map(n => (n.type === "folder" ? `f:${n.name}` : `l:${n.key}`));
		assert.ok(types.includes("f:user"));
		assert.ok(types.includes("l:user"));
	});

	it("leaf without delimiter at nested layer", () => {
		const page = aggregateKeysToTreePage(["user:meta", "user:1:a"], {
			prefix: "user:",
			delimiter: ":",
			pageSize: 100,
			filterPattern: "*"
		});
		assert.deepEqual(
			page.nodes.find(n => n.type === "leaf"),
			{type: "leaf", key: "user:meta"}
		);
	});

	it("filters by pattern and prefix", () => {
		const page = aggregateKeysToTreePage(
			["app:session:1", "app:other:1", "boot:session:2"],
			{
				prefix: "app:",
				delimiter: ":",
				pageSize: 100,
				filterPattern: "*session*"
			}
		);
		assert.equal(page.nodes.length, 1);
		assert.equal(page.nodes[0].type, "folder");
		if (page.nodes[0].type === "folder") assert.equal(page.nodes[0].name, "session");
	});

	it("nested layer with filter shows child folder", () => {
		const page = aggregateKeysToTreePage(
			["shop_geo_cache:history_geo:DELIVERY", "shop_geo_cache:history_geo:PICKUP"],
			{
				prefix: "shop_geo_cache:",
				delimiter: ":",
				pageSize: 100,
				filterPattern: "*history_geo*"
			}
		);
		assert.equal(page.nodes.length, 1);
		assert.equal(page.nodes[0].type, "folder");
		if (page.nodes[0].type === "folder") assert.equal(page.nodes[0].name, "history_geo");
	});
});

describe("TreePageBuilder", () => {
	it("stops adding display slots when full", () => {
		const builder = new TreePageBuilder("", ":", 2, "*");
		builder.addKey("a");
		builder.addKey("b");
		builder.addKey("c");
		assert.equal(builder.build().nodes.length, 2);
	});
});
