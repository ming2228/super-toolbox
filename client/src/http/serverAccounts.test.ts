import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";

it("isolates browser sessions, restores the selected account and clears expired credentials", async t => {
	const previous = axios.defaults.adapter;
	t.after(() => {
		axios.defaults.adapter = previous;
		Reflect.deleteProperty(globalThis, "window");
	});
	const stored = new Map<string, string>();
	let reloads = 0;
	Object.assign(globalThis, {window: {
		sessionStorage: {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem: (key: string, value: string) => stored.set(key, value),
			removeItem: (key: string) => stored.delete(key),
		},
		location: Object.assign(new URL("https://tools.test/"), {reload: () => reloads++}),
	}});
	let lastToken: unknown;
	let loginBody: unknown;
	let recoveryBody: unknown;
	axios.defaults.adapter = async config => {
		const path = config.url!;
		lastToken = config.headers.get("X-Super-Toolbox-Account");
		let result: unknown = null;
		if (path === "/accounts/login") {
			const body = JSON.parse(config.data);
			loginBody = body;
			result = body.username === "root" ? {id: "root", token: "first"} : {id: "other", token: "second"};
		}
		if (path === "/accounts/session" && lastToken) {
			result = {id: lastToken === "first" ? "root" : "other", token: lastToken};
		}
		if (path.startsWith("/accounts/recover")) recoveryBody = JSON.parse(config.data);
		if (path === "/accounts/recovery/generate") result = {recoveryKey: "NTK-example"};
		const expired = path === "/expired" || (path === "/accounts/recover" && JSON.parse(config.data).recoveryKey === "invalid");
		return {config, headers: {}, status: 200, statusText: "OK",
			data: {success: !expired, code: expired ? 401 : 200, message: "", result}};
	};
	const {session, login, logout, generateRecoveryKey, revokeRecoveryKey, recoverAccount, recoveryStatus} = await import("./accounts.ts");
	const {default: http} = await import("./defaultInstance.ts");
	const {default: raw} = await import("./rawInstance.ts");
	assert.equal(await session(), null);
	await login("root", " old ");
	assert.deepEqual(loginBody, {username: "root", password: " old "});
	assert.deepEqual(await session(), {id: "root", token: "first"});
	assert.equal((await recoveryStatus()).needsPassword, true);
	assert.deepEqual(await generateRecoveryKey(" old "), {recoveryKey: "NTK-example"});
	assert.deepEqual(recoveryBody, {currentPassword: " old "});
	assert.equal(lastToken, "first");
	await revokeRecoveryKey(" old ");
	assert.deepEqual(recoveryBody, {currentPassword: " old "});
	assert.equal(lastToken, "first");
	await assert.rejects(recoverAccount("other", "invalid", "new-password"));
	assert.equal(lastToken, undefined);
	assert.equal(reloads, 0);
	await recoverAccount(" other ", " NTK-example\n", "new-password");
	assert.equal(lastToken, undefined);
	assert.deepEqual(recoveryBody, {username: "other", recoveryKey: "NTK-example", password: "new-password"});
	assert.equal((await session())?.id, "root");
	await raw.get("/download");
	assert.equal(lastToken, "first");
	await raw.get("https://external.test/file");
	assert.equal(lastToken, undefined);
	await http.get("/file", undefined, {baseURL: "https://external.test"});
	assert.equal(lastToken, undefined);
	await login("other", "password");
	assert.equal(lastToken, "first");
	assert.deepEqual(await session(), {id: "other", token: "second"});
	await logout();
	assert.equal(lastToken, "second");
	assert.equal(stored.size, 0);
	assert.equal(await session(), null);
	await login("other", "password");
	await session();
	await http.get("/expired");
	assert.equal(stored.size, 0);
	assert.equal(reloads, 1);
});
