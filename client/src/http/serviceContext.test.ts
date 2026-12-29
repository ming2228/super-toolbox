import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";

it("pins requests to their original service, even if navigation is cancelled", async t => {
	const first = "00000000-0000-4000-8000-000000000001";
	const second = "00000000-0000-4000-8000-000000000002";
	const current = "super-toolbox:service";
	const key = "super-toolbox:account-session:";
	const entries = new Map([[current, first], [key + first, "a"], [key + second, "b"]]);
	const storage = {
		getItem: (k: string) => entries.get(k) ?? null,
		setItem: (k: string, value: string) => entries.set(k, value),
		removeItem: (k: string) => entries.delete(k),
	};
	let navigation = "";
	Object.assign(globalThis, {window: {
		superToolboxDesktop: true, superToolboxSession: "device",
		localStorage: storage, sessionStorage: storage,
		location: Object.assign(new URL("http://localhost/"), {replace: (p: string) => navigation = p}),
	}});
	t.after(() => Reflect.deleteProperty(globalThis,"window"));
	const context = await import("./serviceContext.ts");
	const {attachAccountSession, restoreAccountSession, setAccountSession} = await import("./accountSession.ts");
	restoreAccountSession();
	const client = axios.create({adapter: async config => ({
		config, data: config.headers, headers: {}, status: 200, statusText: "OK",
	})});
	attachAccountSession(client);
	assert.equal(context.isLocalRunnerService(), false, "a desktop proxy on localhost is still a remote connection");
	const {pickServerDirectory} = await import("../utils/serverPathPicker.ts");
	const {default: localFiles} = await import("./localFiles.ts");
	const pick = t.mock.method(localFiles, "pickHostDirectory", async () => null);
	const browse = t.mock.fn(() => {});
	await pickServerDirectory(() => assert.fail("must not select a client path"), browse);
	assert.equal(browse.mock.callCount(), 1);
	assert.equal(pick.mock.callCount(), 0);
	context.switchService(second);
	assert.equal(navigation, "/?service=" + second);
	assert.equal(entries.get(current), first);
	const request = (await client.get("/accounts/tree")).data;
	assert.equal(request.get("X-Super-Toolbox-Account"), "a");
	assert.equal(request.get("X-Super-Toolbox-Service"), first);
	const settings = (await client.get("/serviceConnections")).data;
	assert.equal(settings.get("X-Super-Toolbox-Desktop"), "device");
	assert.equal(settings.get("X-Super-Toolbox-Service"), undefined);
	assert.equal(settings.get("X-Super-Toolbox-Account"), undefined);
	setAccountSession("");
	assert.equal(entries.has(key + first), false);
	assert.equal(entries.get(key + second), "b");
});
