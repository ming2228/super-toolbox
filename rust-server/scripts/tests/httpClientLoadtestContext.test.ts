import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import * as s from "../core/utils/httpClientStore.js";
import {MemoryCookieJar} from "../core/utils/httpClientLoadtestContext.js";
import {createCookie, listCookies} from "../core/utils/httpClientCookie.js";

useMemoryStore();

let envId: string;

beforeEach(() => {
	envId = s.createEnvironment("dev").id;
});

describe("MemoryCookieJar", () => {
	it("fromEnvironment(null) is empty", () => {
		assert.deepEqual(MemoryCookieJar.fromEnvironment(null).snapshot(), []);
	});

	it("fromEnvironment copies stored cookies when cookie_auto is on", () => {
		createCookie(envId, {name: "sid", value: "abc", domain: "127.0.0.1", path: "/"});
		const jar = MemoryCookieJar.fromEnvironment(envId);
		assert.deepEqual(jar.snapshot(), [{name: "sid", value: "abc", domain: "127.0.0.1", path: "/"}]);
		const headers = new Headers();
		jar.apply("http://127.0.0.1/api", headers);
		assert.equal(headers.get("cookie"), "sid=abc");
	});

	it("fromEnvironment is empty when cookie_auto is not 1 and does not copy DB", () => {
		createCookie(envId, {name: "sid", value: "abc", domain: "127.0.0.1", path: "/"});
		s.setEnvironmentCookieAuto(envId, false);
		assert.equal(listCookies(envId).length, 1);
		assert.deepEqual(MemoryCookieJar.fromEnvironment(envId).snapshot(), []);
	});

	it("store updates memory only; listCookies DB is unchanged", () => {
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

	it("clone is a deep copy; store on clone does not affect parent", () => {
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
