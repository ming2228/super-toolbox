import assert from "node:assert/strict";
import {afterEach, test} from "node:test";
import defaultInstance from "../http/defaultInstance.ts";
import {saveDownload} from "./saveDownload.ts";
import {downloadJsonFile} from "./jsonFile.ts";

afterEach(() => {
	Reflect.deleteProperty(globalThis, "window");
	Reflect.deleteProperty(globalThis, "document");
});

function desktopEvents() {
	const events: CustomEvent[] = [];
	Object.assign(globalThis, {
		window: {superToolboxDesktop: true, dispatchEvent: (event: CustomEvent) => events.push(event)}
	});
	return events;
}

test("desktop JSON exports send the file and announce the actual saved record", async (t) => {
	const events = desktopEvents();
	const record = {id: 4, name: "数据 (1).json", path: "/Downloads/数据 (1).json", kind: "export", size: 2, createdAt: 1};
	t.mock.method(defaultInstance, "post", async (url: string, form: FormData, options: unknown) => {
		assert.equal(url, "/appDownloads/save");
		assert.deepEqual(options, {timeout: 0});
		const file = form.get("file");
		assert.ok(file instanceof File);
		assert.equal(file.name, "数据.json");
		assert.equal(await file.text(), "{}");
		assert.equal(events.length, 0);
		return {success: true, result: record};
	});
	assert.equal(await downloadJsonFile("数据", "{}"), "saved");
	assert.deepEqual(events.map(({type, detail}) => [type, detail]), [["super-toolbox-download", record]]);
});

test("failed desktop downloads report a single error without a browser fallback", async (t) => {
	const events = desktopEvents();
	const post = t.mock.method(defaultInstance, "post", async () => ({success: false, message: "空间不足"}));
	assert.equal(await saveDownload(new Blob(), "icon.svg", "download"), "failed");
	assert.equal(post.mock.calls[0].arguments[0], "/appDownloads/save?kind=download");
	assert.deepEqual(events.map(({type, detail}) => [type, detail]), [["super-toolbox-download-error", "空间不足"]]);
});

test("browser downloads use a blob URL without sending the file to the server", async (t) => {
	const post = t.mock.method(defaultInstance, "post", async () => {});
	const anchor = {href: "", download: "", style: {}, click: t.mock.fn()};
	Object.assign(globalThis, {
		window: {location: {hostname: "localhost"}},
		document: {createElement: () => anchor, body: {appendChild() {}, removeChild() {}}}
	});
	assert.equal(await saveDownload(new Blob(), "test.pdf"), "browser");
	assert.equal(post.mock.callCount(), 0);
	assert.equal(anchor.click.mock.callCount(), 1);
	assert.equal(anchor.download, "test.pdf");
	assert.match(anchor.href, /^blob:/);
	post.mock.mockImplementation(async () => ({success:false,code:403,message:"仅限本机 Web 数据库导出"}));
	assert.equal(await saveDownload(new Blob(), "proxy.json", "database"), "browser");
	assert.equal(post.mock.callCount(), 1);
	assert.equal(anchor.click.mock.callCount(), 2);
	window.location.hostname = "tools.example.org";
	assert.equal(await saveDownload(new Blob(), "remote.json", "database"), "browser");
	assert.equal(post.mock.callCount(), 1);
	assert.equal(anchor.click.mock.callCount(), 3);
});
