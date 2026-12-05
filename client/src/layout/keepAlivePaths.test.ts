import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_ROUTE,
	KEEP_ALIVE_PATHS,
	isKeepAlivePath,
	matchKeepAlivePath,
	normalizeLastRoute,
} from "./keepAlivePaths.ts";

describe("keepAlivePaths", () => {
	it("lists every keep-alive tool path", () => {
		assert.deepEqual([...KEEP_ALIVE_PATHS], [
			"/json-tools",
			"/json-editor",
			"/tencent-cos",
			"/image-tools",
			"/batch-download",
			"/iconfont",
			"/redis",
			"/database-manager",
			"/code-convert",
			"/db-migrate",
			"/lan-share",
			"/document-viewer",
			"/mind-map",
			"/log-analyzer",
			"/quick-sql",
			"/http-client",
			"/mcp-settings",
			"/git",
		]);
		assert.equal(DEFAULT_ROUTE, "/json-tools");
	});

	it("isKeepAlivePath accepts whitelist only", () => {
		assert.equal(isKeepAlivePath("/redis"), true);
		assert.equal(isKeepAlivePath("/http-client"), true);
		assert.equal(isKeepAlivePath("/mcp-settings"), true);
		assert.equal(isKeepAlivePath("/mind-map"), true);
		assert.equal(isKeepAlivePath("/mcp"), false);
		assert.equal(isKeepAlivePath("/vault"), false);
		assert.equal(isKeepAlivePath("/share/demo"), false);
		assert.equal(isKeepAlivePath("/lan-receive"), false);
		assert.equal(isKeepAlivePath("/lan-upload"), false);
		assert.equal(isKeepAlivePath("/"), false);
		assert.equal(isKeepAlivePath("/redis/extra"), false);
	});

	it("matchKeepAlivePath is exact pathname match", () => {
		assert.equal(matchKeepAlivePath("/quick-sql"), "/quick-sql");
		assert.equal(matchKeepAlivePath("/share/demo"), null);
		assert.equal(matchKeepAlivePath("/share/demo/a"), null);
		assert.equal(matchKeepAlivePath("/"), null);
	});

	it("normalizeLastRoute falls back to the first tool", () => {
		assert.equal(normalizeLastRoute("/redis"), "/redis");
		assert.equal(normalizeLastRoute(null), "/json-tools");
		assert.equal(normalizeLastRoute(""), "/json-tools");
		assert.equal(normalizeLastRoute("/nope"), "/json-tools");
		assert.equal(normalizeLastRoute("/vault"), "/json-tools");
		assert.equal(normalizeLastRoute("/share/x"), "/json-tools");
		assert.equal(normalizeLastRoute("/lan-receive"), "/json-tools");
		assert.equal(normalizeLastRoute("/lan-upload"), "/json-tools");
	});
});
