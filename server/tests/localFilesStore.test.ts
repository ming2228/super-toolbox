import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";

let tmpDir: string;
let mediaRoot: string;
let mediaRoot2: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-files-store-"));
	process.env.CONFIG_STORE_DIR = tmpDir;
	mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "local-files-media-"));
	mediaRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), "local-files-media2-"));
	fs.mkdirSync(path.join(mediaRoot, "videos"));
	fs.writeFileSync(path.join(mediaRoot, "videos", "a.mp4"), "fake");
});

afterEach(() => {
	delete process.env.CONFIG_STORE_DIR;
	fs.rmSync(tmpDir, {recursive: true, force: true});
	fs.rmSync(mediaRoot, {recursive: true, force: true});
	fs.rmSync(mediaRoot2, {recursive: true, force: true});
});

describe("localFilesStore", () => {
	it("creates project with multiple folders and resolves by alias", async () => {
		const {
			createLocalFilesProject,
			listLocalFilesProjects,
			resolveProjectLocation,
			setLocalFilesProjectEnabled,
			getLocalFilesProjectByRoute
		} = await import("../src/utils/localFilesStore.js");

		const created = createLocalFilesProject({
			name: "Demo",
			route: "demo",
			folders: [
				{name: "电影", alias: "movies", rootPath: mediaRoot},
				{name: "文档", alias: "docs", rootPath: mediaRoot2}
			]
		});
		const project = setLocalFilesProjectEnabled(created.id, true);
		assert.equal(project.folders.length, 2);
		assert.equal(listLocalFilesProjects().length, 1);
		assert.ok(getLocalFilesProjectByRoute("demo"));

		const root = resolveProjectLocation(project, "");
		assert.ok("kind" in root);

		const located = resolveProjectLocation(project, "movies/videos/a.mp4");
		assert.ok(!("kind" in located));
		if (!("kind" in located)) {
			assert.equal(located.absPath, path.resolve(mediaRoot, "videos", "a.mp4"));
		}

		assert.throws(() => resolveProjectLocation(project, "movies/../outside.txt"), /越界|文件夹/);
	});

	it("rejects reserved route and duplicate folder aliases", async () => {
		const {createLocalFilesProject} = await import("../src/utils/localFilesStore.js");
		assert.throws(
			() =>
				createLocalFilesProject({
					name: "Bad",
					route: "projects",
					folders: [{name: "a", alias: "a", rootPath: mediaRoot}]
				}),
			/保留字/
		);
		assert.throws(
			() =>
				createLocalFilesProject({
					name: "Dup",
					route: "dup",
					folders: [
						{name: "a", alias: "same", rootPath: mediaRoot},
						{name: "b", alias: "same", rootPath: mediaRoot2}
					]
				}),
			/重复/
		);
	});

	it("migrates legacy rootPath to folders", async () => {
		const {normalizeProject} = await import("../src/utils/localFilesStore.js");
		const migrated = normalizeProject({
			id: "1",
			name: "Old",
			route: "old",
			rootPath: mediaRoot,
			folders: [],
			createdAt: "",
			updatedAt: ""
		});
		assert.equal(migrated.folders.length, 1);
		assert.equal(migrated.folders[0].alias, "root");
		assert.equal(migrated.folders[0].rootPath, mediaRoot);
	});

	it("returns empty list when no projects configured", async () => {
		const {listLocalFilesProjects, getLocalFilesProjectByRoute} = await import(
			"../src/utils/localFilesStore.js"
		);
		assert.equal(listLocalFilesProjects().length, 0);
		assert.equal(getLocalFilesProjectByRoute("any"), undefined);
	});

	it("creates disabled shares and persists toggles without changing them on edit", async () => {
		const store = await import("../src/utils/localFilesStore.js");
		const input = {name: "Demo", route: "demo", folders: [{name: "文件", alias: "files", rootPath: mediaRoot}]};
		const project = store.createLocalFilesProject(input);
		assert.equal(project.enabled, false);
		assert.equal(store.getLocalFilesProjectById(project.id)?.enabled, false);
		assert.equal(store.setLocalFilesProjectEnabled(project.id, true).enabled, true);
		assert.equal(store.updateLocalFilesProject(project.id, {...input, name: "Renamed"}).enabled, true);
		assert.equal(store.setLocalFilesProjectEnabled(project.id, false).enabled, false);
		assert.equal(store.updateLocalFilesProject(project.id, input).enabled, false);
		assert.equal(store.getLocalFilesProjectById(project.id)?.enabled, false);
		assert.throws(() => store.setLocalFilesProjectEnabled(project.id, "false" as unknown as boolean), /布尔/);
		assert.throws(() => store.setLocalFilesProjectEnabled("missing", true), /不存在/);
	});

	it("keeps legacy shares enabled when the flag is absent", async () => {
		const {normalizeProject} = await import("../src/utils/localFilesStore.js");
		const legacy = {id: "old", name: "Old", route: "old", folders: [], createdAt: "", updatedAt: ""};
		assert.equal(normalizeProject(legacy).enabled, true);
		assert.equal(normalizeProject({...legacy, rootPath: mediaRoot}).enabled, true);
		assert.equal(normalizeProject({...legacy, folders: [{id: "f", name: "Files", alias: "files", rootPath: mediaRoot}]}).enabled, true);
	});
});
