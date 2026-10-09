import {describe, it} from "node:test";
import assert from "node:assert/strict";

// These tests catch unsafe cleanup ordering, path flattening and lost header overrides.
const shared = await import("../src/shared/cosStaticSite.js").catch(() => null);
const service = await import("../src/utils/cosStaticSite.js").catch(() => null);

describe("static site upload", () => {
	it("keeps relative paths and applies per-header overrides/removals", () => {
		assert.ok(shared, "static site validation is implemented");
		const plan = shared.normalizeStaticSitePlan({
			connectionId: "c", Bucket: "bucket-125", Region: "ap-guangzhou", Prefix: "html/site",
			headers: {"Cache-Control": "no-cache", "Content-Disposition": "inline"}, cleanup: true,
			files: [{path: "assets/a.js", size: 3, headers: {"cache-control": "max-age=60", "Content-Disposition": null}}]
		});
		assert.equal(plan.Prefix, "html/site/");
		assert.equal(plan.files[0].path, "assets/a.js");
		assert.deepEqual(shared.resolveStaticSiteHeaders(plan.headers, plan.files[0].headers), {"Cache-Control": "max-age=60"});
	});

	it("rejects empty manifests, duplicate paths, traversal and unsupported headers", () => {
		assert.ok(shared, "static site validation is implemented");
		const base = {connectionId: "c", Bucket: "b", Region: "r", Prefix: "html/site/", files: [{path: "index.html", size: 1}]};
		for (const changes of [
			{files: []}, {files: [{path: "../other.html", size: 1}]}, {files: [{path: "/other.html", size: 1}]},
			{files: [{path: "a\\b.html", size: 1}]}, {files: [{path: "a/./b", size: 1}]},
			{files: [base.files[0], base.files[0]]}, {Prefix: "html/../"},
			{headers: {Authorization: "secret"}}, {headers: {"Cache-Control": "no-cache\r\nx: y"}}
		]) assert.throws(() => shared.normalizeStaticSitePlan({...base, ...changes}));
	});

	function fixture(options: {uploadFailure?: string; listFailure?: boolean; cleanup?: boolean; signal?: AbortSignal} = {}) {
		assert.ok(shared, "static site validation is implemented");
		assert.ok(service, "static site deployment is implemented");
		const objects = new Map([
			["html/site/index.html", "old html"], ["html/site/assets/old.js", "old js"],
			["html/site/assets/new.js", "old content"], ["html/site2/keep.js", "outside"],
			["html/site/", "folder"]
		]);
		const events: string[] = [];
		const plan = shared.normalizeStaticSitePlan({
			connectionId: "c", Bucket: "b", Region: "r", Prefix: "html/site/", cleanup: options.cleanup ?? true,
			headers: {"Cache-Control": "no-cache", "Content-Disposition": "inline"},
			files: [{path: "index.html", size: 1}, {path: "assets/new.js", size: 1, headers: {"Cache-Control": "max-age=60"}}]
		});
		const storage = {
			async list(prefix: string, marker?: string) {
				events.push(`list:${marker || "first"}`);
				if (options.listFailure) throw new Error("cannot list");
				assert.equal(prefix, "html/site/");
				return marker ? {keys: ["html/site/assets/new.js", "html/site/"], nextMarker: undefined}
					: {keys: ["html/site/index.html", "html/site/assets/old.js"], nextMarker: "page2"};
			},
			async upload(file: {path: string}, key: string, headers: Record<string, string>) {
				events.push(`upload:${file.path}`);
				if (file.path === options.uploadFailure) throw new Error("upload failed");
				if (file.path.endsWith(".js")) assert.equal(headers["Cache-Control"], "max-age=60");
				assert.equal(headers["Content-Disposition"], "inline");
				assert.equal(headers["Content-Type"], undefined);
				objects.set(key, "new content");
			},
			async remove(keys: string[]) {
				events.push("remove");
				for (const key of keys) objects.delete(key);
				return [];
			}
		};
		return {objects, events, plan, storage, files: plan.files.map((f: {path: string}) => ({path: f.path, filePath: "/tmp/test"}))};
	}

	it("snapshots all pages before uploading and deletes only old unmatched keys", async () => {
		const f = fixture();
		const result = await service!.deployStaticSite({...f});
		assert.deepEqual(f.events.slice(0, 2), ["list:first", "list:page2"]);
		assert.equal(f.events.at(-1), "remove");
		assert.equal(f.objects.has("html/site/assets/old.js"), false);
		assert.equal(f.objects.get("html/site/assets/new.js"), "new content");
		assert.equal(f.objects.get("html/site/index.html"), "new content");
		assert.equal(f.objects.get("html/site2/keep.js"), "outside");
		assert.equal(f.objects.has("html/site/"), true);
		assert.equal(result.deletedCount, 1);
	});

	it("does not clean old files after an upload failure", async () => {
		const f = fixture({uploadFailure: "assets/new.js"});
		const result = await service!.deployStaticSite({...f});
		assert.equal(result.uploadSuccess, false);
		assert.equal(f.objects.get("html/site/assets/old.js"), "old js");
		assert.equal(f.events.includes("remove"), false);
	});

	it("does not upload if the old snapshot cannot be read", async () => {
		const f = fixture({listFailure: true});
		await assert.rejects(service!.deployStaticSite({...f}), /cannot list/);
		assert.equal(f.events.some(e => e.startsWith("upload:")), false);
	});

	it("does not list or delete when cleanup is disabled", async () => {
		const f = fixture({cleanup: false});
		await service!.deployStaticSite({...f});
		assert.equal(f.events.some(e => e.startsWith("list:")), false);
		assert.equal(f.objects.has("html/site/assets/old.js"), true);
	});

	it("checks server-side file completeness before touching COS", async () => {
		const f = fixture();
		await assert.rejects(service!.deployStaticSite({...f, files: f.files.slice(1)}), /文件/);
		assert.deepEqual(f.events, []);
	});

	it("does not clean up when the user disconnects during upload", async () => {
		const f = fixture();
		const controller = new AbortController();
		const upload = f.storage.upload;
		f.storage.upload = async (...args) => {await upload(...args); controller.abort();};
		const result = await service!.deployStaticSite({...f, signal: controller.signal});
		assert.equal(result.uploadSuccess, false);
		assert.equal(f.objects.has("html/site/assets/old.js"), true);
	});

	it("reports individual cleanup failures separately from successful uploads", async () => {
		const f = fixture();
		f.storage.remove = async () => [{key: "html/site/assets/old.js", message: "access denied"}];
		const result = await service!.deployStaticSite({...f});
		assert.equal(result.uploadSuccess, true);
		assert.deepEqual(result.cleanupErrors, [{key: "html/site/assets/old.js", message: "access denied"}]);
	});
});
