import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;
let envId: string;

beforeEach(async () => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "http-lt-cookie-"));
	process.env.SQLITE_DIR = tmp;
	const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
	const s = await import("../src/utils/httpClientStore.js");
	ensureVaultDb();
	envId = s.createEnvironment("dev").id;
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("MemoryCookieJar", () => {
	it("fromEnvironment(null) is empty", async () => {
		const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
		assert.deepEqual(MemoryCookieJar.fromEnvironment(null).snapshot(), []);
	});

	it("fromEnvironment copies stored cookies when cookie_auto is on", async () => {
		const {createCookie} = await import("../src/utils/httpClientCookie.js");
		const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
		createCookie(envId, {name: "sid", value: "abc", domain: "127.0.0.1", path: "/"});
		const jar = MemoryCookieJar.fromEnvironment(envId);
		assert.deepEqual(jar.snapshot(), [{name: "sid", value: "abc", domain: "127.0.0.1", path: "/"}]);
		const headers = new Headers();
		jar.apply("http://127.0.0.1/api", headers);
		assert.equal(headers.get("cookie"), "sid=abc");
	});

	it("fromEnvironment is empty when cookie_auto is not 1 and does not copy DB", async () => {
		const {createCookie, listCookies} = await import("../src/utils/httpClientCookie.js");
		const {setEnvironmentCookieAuto} = await import("../src/utils/httpClientStore.js");
		const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
		createCookie(envId, {name: "sid", value: "abc", domain: "127.0.0.1", path: "/"});
		setEnvironmentCookieAuto(envId, false);
		assert.equal(listCookies(envId).length, 1);
		assert.deepEqual(MemoryCookieJar.fromEnvironment(envId).snapshot(), []);
	});

	it("store updates memory only; listCookies DB is unchanged", async () => {
		const {createCookie, listCookies} = await import("../src/utils/httpClientCookie.js");
		const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
		createCookie(envId, {name: "sid", value: "abc", domain: "127.0.0.1", path: "/"});
		const before = listCookies(envId);
		const jar = MemoryCookieJar.fromEnvironment(envId);
		jar.store("http://127.0.0.1/", ["token=xyz; Path=/"]);
		assert.deepEqual(listCookies(envId), before);
		assert.deepEqual(jar.snapshot(), [
			{name: "sid", value: "abc", domain: "127.0.0.1", path: "/"},
			{name: "token", value: "xyz", domain: "127.0.0.1", path: "/"}
		]);
	});

	it("clone is a deep copy; store on clone does not affect parent", async () => {
		const {MemoryCookieJar} = await import("../src/utils/httpClientLoadtestContext.js");
		const parent = MemoryCookieJar.fromEnvironment(null);
		parent.store("http://127.0.0.1/", ["a=1; Path=/"]);
		const child = parent.clone();
		child.store("http://127.0.0.1/", ["b=2; Path=/"]);
		assert.deepEqual(parent.snapshot(), [{name: "a", value: "1", domain: "127.0.0.1", path: "/"}]);
		assert.deepEqual(child.snapshot(), [
			{name: "a", value: "1", domain: "127.0.0.1", path: "/"},
			{name: "b", value: "2", domain: "127.0.0.1", path: "/"}
		]);
	});
});
