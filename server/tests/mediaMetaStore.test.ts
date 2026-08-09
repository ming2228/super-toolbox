import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmpDir: string;
let mediaFile: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-meta-"));
	process.env.CONFIG_STORE_DIR = tmpDir;
	mediaFile = path.join(tmpDir, "clip.mp4");
	fs.writeFileSync(mediaFile, "video-bytes-aaa");
});

afterEach(async () => {
	const {closeMediaMetaDb} = await import("../src/utils/mediaMetaStore.js");
	closeMediaMetaDb();
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmpDir, {recursive: true, force: true});
});

describe("mediaMetaStore", () => {
	it("keeps progress after path rename when content md5 matches", async () => {
		const {
			resolveMediaItem,
			updateProgress,
			batchByPaths
		} = await import("../src/utils/mediaMetaStore.js");

		const st = fs.statSync(mediaFile);
		const a = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/old-name.mp4",
			absPath: mediaFile,
			size: st.size,
			mtimeMs: st.mtimeMs
		});
		updateProgress({
			projectId: "p1",
			contentMd5: a.contentMd5,
			lastPath: "movies/old-name.mp4",
			position: 123.5,
			duration: 600
		});

		const renamed = path.join(tmpDir, "clip-renamed.mp4");
		fs.renameSync(mediaFile, renamed);
		mediaFile = renamed;
		const st2 = fs.statSync(mediaFile);
		const b = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/new-name.mp4",
			absPath: mediaFile,
			size: st2.size,
			mtimeMs: st2.mtimeMs
		});
		assert.equal(b.contentMd5, a.contentMd5);
		assert.equal(b.position, 123.5);
		assert.equal(b.lastPath, "movies/new-name.mp4");

		const batch = batchByPaths("p1", ["movies/new-name.mp4"]);
		assert.equal(batch.length, 1);
		assert.equal(batch[0].position, 123.5);
	});

	it("lookupMediaItemByPathCache hits without rehash when size+mtime match", async () => {
		const {
			resolveMediaItem,
			lookupMediaItemByPathCache
		} = await import("../src/utils/mediaMetaStore.js");

		const st = fs.statSync(mediaFile);
		const resolved = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/clip.mp4",
			absPath: mediaFile,
			size: st.size,
			mtimeMs: Math.trunc(st.mtimeMs)
		});
		const cached = lookupMediaItemByPathCache({
			projectId: "p1",
			lastPath: "movies/clip.mp4",
			size: st.size,
			mtimeMs: Math.trunc(st.mtimeMs)
		});
		assert.ok(cached);
		assert.equal(cached!.contentMd5, resolved.contentMd5);
		assert.equal(
			lookupMediaItemByPathCache({
				projectId: "p1",
				lastPath: "movies/clip.mp4",
				size: st.size + 1,
				mtimeMs: Math.trunc(st.mtimeMs)
			}),
			null
		);
	});

	it("batch/recent sync hasCover with disk", async () => {
		const {
			resolveMediaItem,
			markHasCover,
			getCoverAbsPath,
			batchByPaths,
			listRecent,
			updateProgress
		} = await import("../src/utils/mediaMetaStore.js");

		const st = fs.statSync(mediaFile);
		const row = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/clip.mp4",
			absPath: mediaFile,
			size: st.size,
			mtimeMs: Math.trunc(st.mtimeMs)
		});
		updateProgress({
			projectId: "p1",
			contentMd5: row.contentMd5,
			lastPath: "movies/clip.mp4",
			position: 10,
			duration: 100
		});
		markHasCover("p1", row.contentMd5);
		const coverPath = getCoverAbsPath(row.contentMd5);
		fs.mkdirSync(path.dirname(coverPath), {recursive: true});
		fs.writeFileSync(coverPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

		assert.equal(batchByPaths("p1", ["movies/clip.mp4"])[0].hasCover, true);
		assert.equal(listRecent("p1", 5)[0].hasCover, true);

		fs.unlinkSync(coverPath);
		assert.equal(batchByPaths("p1", ["movies/clip.mp4"])[0].hasCover, false);
		assert.equal(listRecent("p1", 5)[0].hasCover, false);
	});

	it("shouldRefreshCover skips when cover_position matches within tolerance", async () => {
		const {
			resolveMediaItem,
			markHasCover,
			getCoverAbsPath,
			getMediaItem,
			shouldRefreshCover
		} = await import("../src/utils/mediaMetaStore.js");

		const st = fs.statSync(mediaFile);
		const row = await resolveMediaItem({
			projectId: "p1",
			lastPath: "movies/clip.mp4",
			absPath: mediaFile,
			size: st.size,
			mtimeMs: Math.trunc(st.mtimeMs)
		});
		assert.equal(shouldRefreshCover(null, 10), true);
		assert.equal(shouldRefreshCover(row, 10), true);

		const coverPath = getCoverAbsPath(row.contentMd5);
		fs.mkdirSync(path.dirname(coverPath), {recursive: true});
		fs.writeFileSync(coverPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
		markHasCover("p1", row.contentMd5, 42.0);

		const withCover = getMediaItem("p1", row.contentMd5);
		assert.ok(withCover);
		assert.equal(shouldRefreshCover(withCover, 42.2), false);
		assert.equal(shouldRefreshCover(withCover, 50), true);
	});
});
