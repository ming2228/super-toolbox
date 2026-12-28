import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_ROUTE,
	allowedToolPaths,
	toolDestination,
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
			"/project-runner",
			"/mcp-settings",
			"/git",
			"/ai",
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

describe("account tool access", () => {
	it("only opens AI for root on a service with AI support", () => {
		assert.ok(allowedToolPaths(["ai"], "root").has("/ai"));
		assert.equal(allowedToolPaths([], "root").has("/ai"), false);
		assert.equal(allowedToolPaths(["ai"]).has("/ai"), false);
		assert.equal(toolDestination(allowedToolPaths(["ai", "redis"], "child"), "/ai"), "/redis");
	});

	it("uses the signed-in account and project grant for runner access on any service", () => {
		assert.equal(allowedToolPaths(["project-runner"]).has("/project-runner"), false);
		assert.equal(allowedToolPaths(["project-runner"], "root").has("/project-runner"), true);
		assert.equal(allowedToolPaths(["project-runner"], "alice").has("/project-runner"), true);
		assert.equal(allowedToolPaths(["redis"], "alice").has("/project-runner"), false);
	});

	it("requires root for Git even when a legacy account still lists it", () => {
		assert.deepEqual([...allowedToolPaths(undefined, "root")], [...KEEP_ALIVE_PATHS]);
		assert.equal(allowedToolPaths().has("/git"), false);
		const child = allowedToolPaths(["git", "redis"], "alice");
		assert.equal(child.has("/git"), false);
		assert.equal(toolDestination(child, "/git"), "/redis");
		assert.equal(matchKeepAlivePath("/accounts"), null);
	});

	it("restricts direct access and last-route restoration to exact feature codes", () => {
		const allowed = allowedToolPaths(["git", "redis", "/quick-sql", "unknown"], "root");
		assert.deepEqual([...allowed], ["/redis", "/git"]);
		assert.equal(toolDestination(allowed, "/git"), "/git");
		assert.equal(toolDestination(allowed, "/quick-sql"), "/redis");
		assert.equal(toolDestination(allowedToolPaths([]), DEFAULT_ROUTE), "/accounts");
	});
});
