import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import {useMemoryStore} from "./memoryStore.js";
import {createEnvironment, setEnvironmentCookieAuto} from "../core/utils/httpClientStore.js";
import {listCookies, createCookie, updateCookie, deleteCookie, clearCookies} from "../core/utils/httpClientCookie.js";
import {prepareEnvironment, finishEnvironment} from "../storage/httpEnvironments.js";

useMemoryStore();

let envId: string;

beforeEach(() => {
	envId = createEnvironment("dev").id;
});

describe("httpClientCookie", () => {
	it("does not apply stored cookies when cookie_auto is 0", () => {
		const url = "http://127.0.0.1/";
		const preparedCookies = () => {
			const data: {vars: object; cookies?: ReturnType<typeof listCookies>} = {vars: {}};
			prepareEnvironment(data, envId, {});
			return data.cookies;
		};
		finishEnvironment(envId, {}, [{url, values: ["sid=abc; Path=/"]}]);
		assert.equal(preparedCookies()?.[0].name, "sid");
		assert.equal(preparedCookies()?.[0].value, "abc");
		setEnvironmentCookieAuto(envId, false);
		assert.equal(preparedCookies(), undefined);
		assert.equal(listCookies(envId).length, 1);
		setEnvironmentCookieAuto(envId, true);
		clearCookies(envId);
		assert.deepEqual(preparedCookies(), []);
	});

	it("lists creates updates and deletes a cookie", () => {
		assert.deepEqual(listCookies(envId), []);
		const row = createCookie(envId, {
			name: "sid",
			value: "a",
			domain: "127.0.0.1",
			path: "/"
		});
		assert.equal(listCookies(envId).length, 1);
		const updated = updateCookie(row.id, {
			name: "sid",
			value: "b",
			domain: "127.0.0.1",
			path: "/api"
		});
		assert.equal(updated.value, "b");
		assert.equal(updated.path, "/api");
		deleteCookie(envId, row.id);
		assert.equal(listCookies(envId).length, 0);
	});
});
