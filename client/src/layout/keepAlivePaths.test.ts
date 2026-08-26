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
	it("lists every keep-alive tool path plus vault", () => {
		assert.deepEqual([...KEEP_ALIVE_PATHS], [
			"/json-tools",
			"/json-editor",
			"/tencent-cos",
			"/iconfont",
			"/redis",
			"/code-convert",
			"/db-migrate",
			"/lan-share",
			"/document-viewer",
			"/quick-sql",
			"/vault",
		]);
		assert.equal(DEFAULT_ROUTE, "/vault");
	});

	it("isKeepAlivePath accepts whitelist only", () => {
		assert.equal(isKeepAlivePath("/redis"), true);
		assert.equal(isKeepAlivePath("/vault"), true);
		assert.equal(isKeepAlivePath("/share/demo"), false);
		assert.equal(isKeepAlivePath("/"), false);
		assert.equal(isKeepAlivePath("/redis/extra"), false);
	});

	it("matchKeepAlivePath is exact pathname match", () => {
		assert.equal(matchKeepAlivePath("/quick-sql"), "/quick-sql");
		assert.equal(matchKeepAlivePath("/share/demo"), null);
		assert.equal(matchKeepAlivePath("/share/demo/a"), null);
		assert.equal(matchKeepAlivePath("/"), null);
	});

	it("normalizeLastRoute falls back to vault", () => {
		assert.equal(normalizeLastRoute("/redis"), "/redis");
		assert.equal(normalizeLastRoute(null), "/vault");
		assert.equal(normalizeLastRoute(""), "/vault");
		assert.equal(normalizeLastRoute("/nope"), "/vault");
		assert.equal(normalizeLastRoute("/share/x"), "/vault");
	});
});
