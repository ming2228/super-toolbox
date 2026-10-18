import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {buildLanShareUrl, selectLanShareHost} from "./lanShareUrl.ts";

describe("LAN project sharing", () => {
	it("preserves the browser protocol, port and encoded project path for mobile access", () => {
		assert.equal(
			buildLanShareUrl({protocol: "http:", port: "5173"}, "192.168.1.8", "/share/my%20project"),
			"http://192.168.1.8:5173/share/my%20project"
		);
		assert.equal(
			buildLanShareUrl({protocol: "https:", port: ""}, "192.168.1.8", "/share/photos"),
			"https://192.168.1.8/share/photos"
		);
	});

	it("prefers the currently reachable LAN address over another network adapter", () => {
		assert.equal(selectLanShareHost(["10.0.0.2", "192.168.1.8"], "192.168.1.8"), "192.168.1.8");
	});

	it("keeps the selected adapter on refresh and replaces it if it disappears", () => {
		assert.equal(selectLanShareHost(["10.0.0.2", "192.168.1.8"], "10.0.0.2", "192.168.1.8"), "192.168.1.8");
		assert.equal(selectLanShareHost(["10.0.0.2"], "localhost", "192.168.1.8"), "10.0.0.2");
	});

	it("never falls back to localhost when no LAN address is available", () => {
		assert.equal(selectLanShareHost([], "localhost"), "");
		assert.equal(selectLanShareHost([], "127.0.0.1", "192.168.1.8"), "");
	});
});
