import {beforeEach, afterEach, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {localFilesRoutes} from "../src/routes/localFiles.js";
import {resetZipJobsForTests, getZipJob} from "../src/utils/lanShareZipJobs.js";
import {closeMediaMetaDb, getCoverAbsPath} from "../src/utils/mediaMetaStore.js";

let tmp: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "share-project-routes-"));
	process.env.CONFIG_STORE_DIR = tmp;
	fs.mkdirSync(path.join(tmp, "files"));
	fs.writeFileSync(path.join(tmp, "files", "hello.txt"), "hello");
});
afterEach(() => {
	closeMediaMetaDb();
	resetZipJobsForTests();
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

it("defaults to disabled, enforces toggles on share endpoints, and preserves status on edit", async () => {
	const app = Fastify();
	await app.register(localFilesRoutes, {prefix: "/localFiles"});
	try {
		const input = {name: "Demo", route: "demo", folders: [{name: "Files", alias: "files", rootPath: path.join(tmp, "files")}]};
		const created = (await app.inject({method: "POST", url: "/localFiles/projects", payload: input})).json();
		assert.equal(created.code, 200);
		assert.equal(created.result.enabled, false);
		const id = created.result.id;
		const toggle = async (enabled: unknown) => (await app.inject({method: "POST", url: `/localFiles/projects/${id}/enabled`, payload: {enabled}})).json();
		const getPaths = ["/demo", "/demo/files", "/demo/files/hello.txt", "/download/demo/files/hello.txt", "/tree/demo/files", "/tree-children/demo/files", "/remux/demo/files/video.flv"];
		const assertDisabled = async () => {
			for (const suffix of getPaths) {
				const res = await app.inject(`/localFiles${suffix}`);
				assert.equal(res.json().code, 403, suffix);
				assert.match(res.json().message, /未启用/);
			}
			for (const [url, payload] of [
				["/zip-jobs", {project: "demo", path: "files"}],
				["/meta/resolve", {projectId: id, path: "files/hello.txt"}],
				["/meta/batch", {projectId: id, paths: ["files/hello.txt"]}]
			] as const) {
				assert.equal((await app.inject({method: "POST", url: `/localFiles${url}`, payload})).json().code, 403, url);
			}
		};
		await assertDisabled();
		assert.equal((await toggle("true")).code, 400);
		assert.equal((await toggle(null)).code, 400);
		assert.equal((await toggle(true)).result.enabled, true);
		assert.equal((await app.inject("/localFiles/demo")).json().code, 200);
		assert.equal((await app.inject("/localFiles/download/demo/files/hello.txt")).body, "hello");
		const media = (await app.inject({method: "POST", url: "/localFiles/meta/resolve", payload: {projectId: id, path: "files/hello.txt"}})).json().result;
		const coverPath = getCoverAbsPath(media.contentMd5);
		fs.mkdirSync(path.dirname(coverPath), {recursive: true});
		fs.writeFileSync(coverPath, "test-cover");
		const coverUrl = `/localFiles/meta/cover/${media.contentMd5}`;
		assert.equal((await app.inject(coverUrl)).body, "test-cover");
		const job = (await app.inject({method: "POST", url: "/localFiles/zip-jobs", payload: {project: "demo", path: "files"}})).json().result;
		for (let i = 0; i < 100 && getZipJob(job.jobId)?.status !== "ready"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(getZipJob(job.jobId)?.status, "ready");
		assert.equal((await toggle(false)).result.enabled, false);
		await assertDisabled();
		assert.equal((await app.inject(coverUrl)).json().code, 403);
		for (const suffix of ["", "/file"]) {
			assert.equal((await app.inject(`/localFiles/zip-jobs/${job.jobId}${suffix}`)).json().code, 403);
		}
		assert.equal((await app.inject({method: "POST", url: `/localFiles/projects/${id}/update`, payload: input})).json().result.enabled, false);
		assert.equal((await app.inject("/localFiles/projects")).json().result[0].enabled, false);
		await toggle(true);
		assert.equal((await app.inject(coverUrl)).body, "test-cover");
		assert.equal((await app.inject(`/localFiles/zip-jobs/${job.jobId}/file`)).statusCode, 200);
	} finally {
		await app.close();
	}
});
