import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	LAN_UPLOAD_KEY_PARAM,
	buildLanUploadUrl,
	readLanUploadKey,
	stripLanUploadKey
} from "./lanReceiveUrl.ts";

describe("lanReceiveUrl", () => {
	it("builds upload URL without key", () => {
		assert.equal(
			buildLanUploadUrl({protocol: "http:", host: "192.168.1.8", port: "3000"}),
			"http://192.168.1.8:3000/lan-upload"
		);
	});

	it("appends encoded key query so scan can skip password entry", () => {
		assert.equal(
			buildLanUploadUrl({
				protocol: "http:",
				host: "192.168.1.8",
				port: "3000",
				key: "p@ss word"
			}),
			`http://192.168.1.8:3000/lan-upload?${LAN_UPLOAD_KEY_PARAM}=p%40ss%20word`
		);
	});

	it("omits empty port and blank key", () => {
		assert.equal(
			buildLanUploadUrl({protocol: "https:", host: "box.local", key: "   "}),
			"https://box.local/lan-upload"
		);
	});

	it("reads key from search string", () => {
		assert.equal(readLanUploadKey(`?${LAN_UPLOAD_KEY_PARAM}=secret`), "secret");
		assert.equal(readLanUploadKey(`${LAN_UPLOAD_KEY_PARAM}=a%2Bb&x=1`), "a+b");
		assert.equal(readLanUploadKey("?foo=1"), "");
		assert.equal(readLanUploadKey(""), "");
	});

	it("strips key and keeps other params", () => {
		assert.equal(stripLanUploadKey(`?${LAN_UPLOAD_KEY_PARAM}=secret&x=1`), "?x=1");
		assert.equal(stripLanUploadKey(`?${LAN_UPLOAD_KEY_PARAM}=secret`), "");
	});
});
