import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {normalizeStaticSitePlan, resolveStaticSiteHeaders} from "./cosStaticSite.ts";

describe("static site upload", () => {
	it("keeps relative paths and applies per-header overrides/removals", () => {
		const plan = normalizeStaticSitePlan({
			connectionId: "c", Bucket: "bucket-125", Region: "ap-guangzhou", Prefix: "html/site",
			headers: {"Cache-Control": "no-cache", "Content-Disposition": "inline"}, cleanup: true,
			files: [{path: "assets/a.js", size: 3, headers: {"cache-control": "max-age=60", "Content-Disposition": null}}]
		});
		assert.equal(plan.Prefix, "html/site/");
		assert.equal(plan.files[0].path, "assets/a.js");
		assert.deepEqual(resolveStaticSiteHeaders(plan.headers, plan.files[0].headers), {"Cache-Control": "max-age=60"});
	});

	it("rejects empty manifests, duplicate paths, traversal and unsupported headers", () => {
		const base = {connectionId: "c", Bucket: "b", Region: "r", Prefix: "html/site/", files: [{path: "index.html", size: 1}]};
		for (const changes of [
			{files: []}, {files: [{path: "../other.html", size: 1}]}, {files: [{path: "/other.html", size: 1}]},
			{files: [{path: "a\\b.html", size: 1}]}, {files: [{path: "a/./b", size: 1}]},
			{files: [base.files[0], base.files[0]]}, {Prefix: "html/../"},
			{headers: {Authorization: "secret"}}, {headers: {"Cache-Control": "no-cache\r\nx: y"}}
		]) assert.throws(() => normalizeStaticSitePlan({...base, ...changes}));
	});
});
