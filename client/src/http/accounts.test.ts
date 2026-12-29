import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";

it("uses the current desktop session after switching accounts and clears it after logout", async t => {
	const previousAdapter = axios.defaults.adapter;
	t.after(() => {
		axios.defaults.adapter = previousAdapter;
		Reflect.deleteProperty(globalThis, "window");
	});
	Object.assign(globalThis, {window: {
		superToolboxDesktop: true, superToolboxSession: "desktop",
		location: new URL("http://localhost/")
	}});

	let active: string | null = "root";
	const requests: [string, unknown][] = [];
	axios.defaults.adapter = async config => {
		const path = config.url!;
		requests.push([path, config.headers.get("X-Super-Toolbox-Account")]);
		let result: unknown = null;
		if (path === "/accounts/session") {
			result = active && {id: active, token: active === "root" ? "" : active + "-session"};
		}
		if (path === "/accounts/login") active = JSON.parse(config.data).username;
		if (path === "/accounts/tree") result = {me: active};
		if (path === "/accounts/logout") active = null;
		return {config, headers: {}, status: 200, statusText: "OK",
			data: {success: true, code: 200, message: "", result}};
	};

	const {session, login, logout, getAccounts, recoveryStatus} = await import("./accounts.ts");
	assert.deepEqual(await session(), {id: "root", token: ""});
	assert.equal((await recoveryStatus()).needsPassword, false);
	await login("first", "password");
	assert.equal((await session())?.id, "first");
	assert.equal((await recoveryStatus()).needsPassword, true);
	assert.equal((await getAccounts()).me, "first");
	await login("second", "password");
	assert.equal((await session())?.id, "second");
	assert.equal((await getAccounts()).me, "second");
	await logout();
	assert.equal(await session(), null);
	await login("first", "password");
	assert.deepEqual(requests.filter(([url]) => url === "/accounts/tree"), [
		["/accounts/tree", "first-session"],
		["/accounts/tree", "second-session"],
	]);
	assert.deepEqual(requests.at(-1), ["/accounts/login", undefined]);
});
