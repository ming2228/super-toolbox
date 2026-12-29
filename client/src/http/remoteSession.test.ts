import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";
import {credentialKey} from "./sessionStore.ts";

it("renews and forgets only the selected remote desktop connection", async t => {
	const first = "00000000-0000-4000-8000-000000000001";
	const second = "00000000-0000-4000-8000-000000000002";
	const key = credentialKey(first);
	const entries = new Map([
		["super-toolbox:service", first],
		[key, JSON.stringify({token: "active"})],
		[credentialKey(second), JSON.stringify({token: "other"})],
	]);
	const previous = axios.defaults.adapter;
	t.after(() => {
		axios.defaults.adapter = previous;
		Reflect.deleteProperty(globalThis,"window");
	});
	const localStorage = {
		getItem: (k: string) => entries.get(k) ?? null,
		setItem: (k: string, value: string) => entries.set(k, value),
		removeItem: (k: string) => entries.delete(k),
	};
	Object.assign(globalThis, {window: {
		superToolboxDesktop: true, superToolboxSession: "device",
		localStorage, sessionStorage: {getItem() { return null; }, setItem() {}, removeItem() {}},
		location: new URL("http://localhost/"), setTimeout() { return 1; },
	}});
	const extended = Date.now() + 7 * 86400000;
	const requests: string[] = [];
	axios.defaults.adapter = async config => {
		requests.push(config.url!);
		assert.equal(config.headers.get("X-Super-Toolbox-Desktop"), "device");
		assert.equal(config.headers.get("X-Super-Toolbox-Service"), first);
		assert.equal(config.headers.get("X-Super-Toolbox-Account"), "active");
		const expiresAt = config.url === "/accounts/renew" ? extended : Date.now() + 60000;
		return {config, headers: {}, status: 200, statusText: "OK",
			data: {success: true, code: 200, message: "", result: {id: "root", token: "active", expiresAt}}};
	};
	const {session} = await import("./accounts.ts");
	const {forgetService} = await import("./serviceContext.ts");
	await session();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(requests, ["/accounts/session", "/accounts/renew"]);
	assert.deepEqual(JSON.parse(entries.get(key)!), {token: "active", expiresAt: extended});
	forgetService(first);
	assert.equal(entries.has(key), false);
	assert.equal(JSON.parse(entries.get(credentialKey(second))!).token, "other");
});
