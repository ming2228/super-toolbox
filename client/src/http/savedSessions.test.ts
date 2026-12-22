import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";
import {selectedServer, webServerKey, webServiceId} from "./webServer.ts";
import {credentialKey} from "./sessionStore.ts";

function storage() {
	return {
		getItem(key: string) { return this[key] ?? null; },
		setItem(key: string, value: string) { this[key] = value; },
		removeItem(key: string) { delete this[key]; },
	} as unknown as Storage;
}

it("migrates validated Web credentials, restores exact origins and ignores stale responses", async t => {
	const a = "https://tools.test";
	const b = "https://tools.test:8080";
	const key = credentialKey(webServiceId(a));
	const other = credentialKey(webServiceId(b));
	const local = storage();
	const tab = storage();
	let reloads = 0;
	const page = Object.assign(new URL("https://ui.test/"), {reload() { reloads++; }});
	const day = 86400000;
	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	const timers = new Map<number, {fn: () => Promise<void>; delay: number}>();
	Object.assign(globalThis, {window: {
		location: page, localStorage: local, sessionStorage: tab,
		setTimeout(fn: () => Promise<void>, delay: number) {
			timers.set(1, {fn, delay});
			return 1;
		},
		clearTimeout(id: number) { timers.delete(id); },
	}});
	const previous = axios.defaults.adapter;
	t.after(() => {
		axios.defaults.adapter = previous;
		Reflect.deleteProperty(globalThis, "window");
	});

	tab.setItem(webServerKey, a);
	tab.setItem(key, "legacy");
	assert.equal(selectedServer(), a);
	page.searchParams.set("server", b);
	assert.equal(selectedServer(), "");
	local.setItem(other, JSON.stringify({token: "other", expiresAt: now + day}));
	assert.equal(selectedServer(), b);
	page.searchParams.set("server", "bad");
	assert.equal(selectedServer(), "");
	page.searchParams.set("server", "https://TOOLS.test:443/");
	assert.equal(selectedServer(), a);
	page.pathname = "/share/key";
	assert.equal(selectedServer(), "");
	page.pathname = "/";

	let renewals = 0;
	let expiresAt = now + day;
	let replaceDuringRenew = false;
	axios.defaults.adapter = async config => {
		assert.equal(config.baseURL, a);
		assert.equal(config.headers.get("X-Node-Tools-Account"), "legacy");
		if (config.url === "/accounts/renew") {
			renewals++;
			assert.equal(config.method, "post");
			expiresAt = now + day * 7;
			if (replaceDuringRenew) local.setItem(key, JSON.stringify({token: "new"}));
		}
		if (config.url === "/expired") {
			return {config, headers: {}, status: 401, statusText: "Unauthorized", data: null};
		}
		const result = {id: "root", token: "legacy", expiresAt};
		return {config, headers: {}, status: 200, statusText: "OK",
			data: {success: true, code: 200, message: "", result}};
	};
	const {session, logout, login} = await import("./accounts.ts");
	const {savedServers, switchToSavedSession, hasSavedSession} = await import("./accountSession.ts");
	await session();
	assert.equal(tab.getItem(key), null);
	assert.equal(JSON.parse(local.getItem(key)!).token, "legacy");
	assert.equal(renewals, 0);
	assert.equal(timers.get(1)?.delay, 1);
	tab.removeItem(webServerKey);
	page.search = "";
	assert.equal(selectedServer(), a);
	assert.deepEqual(savedServers().sort(), [a, b]);
	switchToSavedSession(b);
	assert.equal(selectedServer(), b);
	assert.throws(() => switchToSavedSession("http://tools.test"));
	switchToSavedSession(a);

	expiresAt--;
	await session();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(renewals, 1);
	assert.equal(JSON.parse(local.getItem(key)!).expiresAt, now + day * 7);
	assert.equal(timers.get(1)?.delay, 6 * day + 1);
	local.setItem(key, JSON.stringify({token: "legacy", expiresAt: now + day - 1}));
	replaceDuringRenew = true;
	await timers.get(1)!.fn();
	assert.equal(renewals, 2);
	await logout();
	assert.equal(JSON.parse(local.getItem(key)!).token, "new");
	assert.ok(hasSavedSession(b));

	// Another tab finishes login while this document is still awaiting a response.
	const {default: http} = await import("./defaultInstance.ts");
	local.setItem(key, JSON.stringify({token: "legacy"}));
	await session();
	const pending = login("other", "password");
	local.setItem(key, JSON.stringify({token: "newer"}));
	await assert.rejects(pending, /登录状态已变更/);
	await assert.rejects(login("other", "password"), /登录状态已变更/);
	await http.get("/expired");
	assert.equal(reloads, 1);
	assert.equal(JSON.parse(local.getItem(key)!).token, "newer");
	assert.ok(hasSavedSession(b));
	local.setItem(other, JSON.stringify({token: "other", expiresAt: now}));
	assert.equal(hasSavedSession(b), false);
	assert.equal(local.getItem(other), null);
	Object.defineProperty(window, "localStorage", {get() { throw new Error("storage disabled"); }});
	Object.defineProperty(window, "sessionStorage", {get() { throw new Error("storage disabled"); }});
	assert.deepEqual(savedServers(), []);
	assert.equal(hasSavedSession(a), false);
});
