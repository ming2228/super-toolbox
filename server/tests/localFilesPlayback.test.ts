import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {localFilesRoutes} from "../src/routes/localFiles.ts";
import {closeMediaMetaDb} from "../src/utils/mediaMetaStore.ts";
import {resolveFfmpegBin} from "../src/utils/extractVideoFrame.ts";

test("FLV HTTP playback returns playable media and reports invalid files before sending MP4 headers", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "share-playback-"));
	const oldConfig = process.env.CONFIG_STORE_DIR;
	const oldSqlite = process.env.SQLITE_DIR;
	process.env.CONFIG_STORE_DIR = dir;
	process.env.SQLITE_DIR = path.join(dir, "db");
	const app = Fastify();
	try {
		const generated = spawnSync(resolveFfmpegBin(), ["-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10", "-t", "2", "-c:v", "flv", path.join(dir, "第2集.flv")], {windowsHide: true});
		assert.equal(generated.status, 0, generated.stderr.toString());
		await writeFile(path.join(dir, "broken.flv"), "not a video");
		await app.register(localFilesRoutes, {prefix: "/localFiles"});
		const created = (await app.inject({method: "POST", url: "/localFiles/projects", payload: {name: "Playback", route: "playback", folders: [{name: "Files", alias: "files", rootPath: dir}]}})).json();
		assert.equal(created.code, 200);
		await app.inject({method: "POST", url: `/localFiles/projects/${created.result.id}/enabled`, payload: {enabled: true}});
		const address = await app.listen({host: "127.0.0.1", port: 0});
		for (const suffix of ["", "?t=0.5&transcode=1"]) {
			const response = await fetch(`${address}/localFiles/remux/playback/files/${encodeURIComponent("第2集.flv")}${suffix}`);
			assert.equal(response.status, 200);
			assert.match(response.headers.get("content-type")!, /video\/mp4/);
			assert.ok((await response.arrayBuffer()).byteLength > 1000);
		}
		const meta = (await app.inject({method: "POST", url: "/localFiles/meta/resolve", payload: {projectId: "playback", path: "files/第2集.flv"}})).json();
		assert.equal(meta.code, 200);
		assert.ok(meta.result.duration >= 2 && meta.result.duration < 2.5);
		const broken = await fetch(`${address}/localFiles/remux/playback/files/broken.flv`);
		assert.equal(broken.status, 500);
		assert.match((await broken.json()).message, /无法读取视频/);
	} finally {
		await app.close();
		closeMediaMetaDb();
		if (oldConfig === undefined) delete process.env.CONFIG_STORE_DIR; else process.env.CONFIG_STORE_DIR = oldConfig;
		if (oldSqlite === undefined) delete process.env.SQLITE_DIR; else process.env.SQLITE_DIR = oldSqlite;
		await rm(dir, {recursive: true, force: true});
	}
});
