import assert from "node:assert/strict";
import {after, beforeEach, test} from "node:test";
import {webServiceId} from "../http/webServer.ts";
import {credentialKey} from "../http/sessionStore.ts";
import {initializeUserStorage} from "./userStorage.ts";

const server = "http://127.0.0.1:47864";
const service = webServiceId(server);
const entries = new Map([[credentialKey(service), JSON.stringify({token: "test"})]]);
const storage = {
	getItem: (key: string) => entries.get(key) ?? null,
	setItem: (key: string, value: string) => entries.set(key, value),
	removeItem: (key: string) => entries.delete(key),
};
const page = Object.assign(new EventTarget(), {
	location: new URL("http://localhost/?server=" + server),
	localStorage: storage,
	superToolboxDesktop: false,
});
Object.assign(globalThis, {window: page, document: {
	createElement: () => ({style: {}, click() {}}), body: {appendChild() {}, removeChild() {}},
}});
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: storage});
after(() => {
	for (const key of ["window", "document", "localStorage"]) Reflect.deleteProperty(globalThis, key);
});

// 服务在首次导入时绑定当前页面。
const {startBrowserDownload} = await import("./utils.ts");
const {browserDownloads, browserDownloadsChanged, browserDownloadLimit, clearBrowserDownloads} = await import("./browserDownloads.ts");
beforeEach(() => {
	page.location.hostname = "localhost";
	page.superToolboxDesktop = false;
	initializeUserStorage("root", false, service);
	clearBrowserDownloads();
});

test("browser history saves only the suggested filename and time for the active service and user", () => {
	let updates = 0;
	page.addEventListener(browserDownloadsChanged, () => updates++, {once: true});
	startBrowserDownload("/private/file?token=secret", "report.pdf");
	assert.equal(updates, 1);
	const [record] = browserDownloads();
	assert.deepEqual(record, {name: "report.pdf", createdAt: record.createdAt});
	assert.ok(Number.isFinite(record.createdAt));
	startBrowserDownload("blob:secret", "https://example.org/secret");
	assert.equal(browserDownloads()[0].name, "未命名文件");
	assert.doesNotMatch(JSON.stringify([...entries]), /secret|private/);
	initializeUserStorage("member", false, service);
	assert.deepEqual(browserDownloads(), []);
	initializeUserStorage("root", false, webServiceId("http://localhost:8123"));
	assert.deepEqual(browserDownloads(), []);
	initializeUserStorage("root", false, service);
	assert.equal(browserDownloads().length, 2);
	clearBrowserDownloads();
	assert.deepEqual(browserDownloads(), []);
});

test("browser history keeps the newest downloads including repeated filenames", () => {
	for (let i = 0; i <= browserDownloadLimit; i++) startBrowserDownload("blob:file", String(i));
	startBrowserDownload("blob:file", String(browserDownloadLimit));
	const records = browserDownloads();
	assert.equal(records.length, browserDownloadLimit);
	assert.equal(records[0].name, String(browserDownloadLimit));
	assert.equal(records[1].name, records[0].name);
	assert.equal(records.at(-1)?.name, "2");
});

test("remote pages and desktop do not write browser history", () => {
	page.location.hostname = "192.168.1.20";
	startBrowserDownload("blob:file", "remote");
	page.location.hostname = "localhost";
	page.superToolboxDesktop = true;
	startBrowserDownload("blob:file", "desktop");
	assert.deepEqual(browserDownloads(), []);
});

test("storage errors do not interrupt downloads", t => {
	t.mock.method(storage, "setItem", () => { throw new Error("quota exceeded"); });
	assert.doesNotThrow(() => startBrowserDownload("blob:file", "test.pdf"));
	assert.deepEqual(browserDownloads(), []);
});
