import assert from "node:assert/strict";
import {it} from "node:test";
import axios from "axios";

it("uses the same-origin server settings API and changes only the requested switch", async t => {
	const previous = axios.defaults.adapter;
	t.after(() => { axios.defaults.adapter = previous; });
	const state = {desktop: true, webEnabled: false, lanEnabled: false, addresses: []};
	const requests: unknown[] = [];
	axios.defaults.adapter = async config => {
		const patch = config.data && JSON.parse(config.data);
		requests.push([config.method, config.url, config.headers.get("X-Super-Toolbox-Server-Settings"), patch]);
		Object.assign(state, patch);
		return {config, headers: {}, status: 200, statusText: "OK",
			data: {success: true, code: 200, message: "", result: {...state}}};
	};
	const {getServerSettings, setServerSettings} = await import("./serverSettings.ts");
	assert.equal((await getServerSettings()).result.webEnabled, false);
	assert.equal((await setServerSettings({webEnabled: true})).result.webEnabled, true);
	assert.equal((await setServerSettings({lanEnabled: true})).result.lanEnabled, true);
	assert.deepEqual(requests, [
		["get", "/serverSettings", undefined, undefined],
		["put", "/serverSettings", "1", {webEnabled: true}],
		["put", "/serverSettings", "1", {lanEnabled: true}]
	]);
});
