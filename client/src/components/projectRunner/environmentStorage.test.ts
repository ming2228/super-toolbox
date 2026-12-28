import assert from "node:assert/strict";
import {test} from "node:test";
import http from "../../http/defaultInstance.ts";
import {envApi} from "../../http/runnerEnvironment.ts";
import {storageParent, storagePaths} from "./EnvironmentSettings.tsx";
import {bytes} from "./EnvironmentManager.tsx";

test("the picker starts at the parent, preserving Unix and Windows filesystem roots", () => {
	assert.equal(storageParent("/.super-toolbox"), "/");
	assert.equal(storageParent("/home/dev/.super-toolbox"), "/home/dev");
	assert.equal(storageParent("C:\\.super-toolbox"), "C:\\");
	assert.equal(storageParent("D:\\项目 工具\\.super-toolbox"), "D:\\项目 工具");
});

test("preview uses the service platform's separators and appends each hidden directory once", () => {
	for (const [root, separator] of [["/tools/.super-toolbox", "/"], ["D:\\tools\\.super-toolbox", "\\"]]) {
		assert.deepEqual(storagePaths(root), [
			{kind: "jdk", path: root + separator + ".jdks"},
			{kind: "maven", path: root + separator + ".mavens"},
			{kind: "git", path: root + separator + ".gits"},
			{kind: "ai", path: root + separator + ".ai"},
		]);
	}
	assert.equal(bytes(1_500_000_000), "1.5 GB");
});

test("only AI keeps its registered download path until migration", () => {
	const paths = storagePaths("/new/.super-toolbox", "/old/.super-toolbox/.ai");
	assert.equal(paths.find(item => item.kind === "ai")?.path, "/old/.super-toolbox/.ai");
	assert.ok(paths.filter(item => item.kind !== "ai").every(item => item.path.startsWith("/new/")));
});

test("migration and future-only changes submit an explicit choice and the corresponding preview revision", async t => {
	const calls: unknown[] = [];
	t.mock.method(http, "post", async (path: string, body: unknown) => {
		assert.equal(path, "/projectRunner/environment");
		calls.push(body);
		return {success: false, message: "目录已变化"};
	});
	await envApi.storage();
	await envApi.previewStorage("/tools");
	const result = await envApi.saveStorage("/tools", false, "first");
	assert.equal(result.message, "目录已变化");
	await envApi.saveStorage("", true, "second");
	await envApi.cancelStorage("migration");
	assert.deepEqual(calls, [
		{action: "storage"}, {action: "previewStorage", path: "/tools"},
		{action: "saveStorage", path: "/tools", migrate: false, revision: "first"},
		{action: "saveStorage", path: "", migrate: true, revision: "second"},
		{action: "cancelStorage", id: "migration"},
	]);
});
