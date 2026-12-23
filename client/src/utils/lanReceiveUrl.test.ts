import {it} from "node:test";
import assert from "node:assert/strict";
import {buildLanUploadUrl, readLanUploadTicket} from "./lanReceiveUrl.ts";

it("builds a plain upload address without credentials", () => {
	assert.equal(buildLanUploadUrl({protocol:"http:", host:"192.168.1.8", port:"3000"}),
		"http://192.168.1.8:3000/lan-upload");
	assert.equal(readLanUploadTicket(""), "");
});

it("carries the one-time ticket only in the fragment", () => {
	const url = new URL(buildLanUploadUrl({protocol:"https:", host:"box.local", ticket:"a_b-c+1"}));
	assert.equal(url.search, "");
	assert.equal(url.pathname, "/lan-upload");
	assert.equal(readLanUploadTicket(url.hash), "a_b-c+1");
	assert.equal(readLanUploadTicket("#key=old"), "");
});
